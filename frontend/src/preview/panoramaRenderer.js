import { mesh } from '../glMesh.js'

// 从镜头发射每个屏幕像素的视线，用球面经纬度读取原片。只改变看向和视角。
const vertex = `
  layout(location=0) in vec2 pos;
  out vec2 screen;
  void main() {
    screen = pos;
    gl_Position = vec4(pos, 0., 1.);
  }`
const fragment = `
  uniform sampler2D photo;
  uniform vec4 camera;
  in vec2 screen;
  out vec4 color;
  const float pi = 3.14159265359;
  void main() {
    vec2 p = screen * camera.xy;
    float c = cos(camera.w), s = sin(camera.w);
    vec3 ray = normalize(vec3(p.x, c*p.y+s, c-s*p.y));
    vec2 uv = vec2(0.5 + (atan(ray.x,ray.z)+camera.z)/(2.*pi),
                   0.5 - asin(clamp(ray.y,-1.,1.))/pi);
    // 在全景接缝两侧取最短经度差，避免错误的缩略级别造成竖线。
    vec2 dx = dFdx(uv), dy = dFdy(uv);
    dx.x -= round(dx.x);
    dy.x -= round(dy.x);
    color = textureGrad(photo, uv, dx, dy);
  }`

export function panoramaRenderer(canvas) {
  const gl = canvas.getContext('webgl2', { alpha:false, depth:false, antialias:false })
  if (!gl) throw Error('浏览器无法开启 WebGL 2，请检查硬件加速')
  const surface = mesh(gl,vertex,fragment)
  surface.upload(new Float32Array([-1,-1, 3,-1, -1,3]),2)
  const camera = surface.uniform('camera')
  const limit = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE),
    matchMedia('(pointer:coarse)').matches || navigator.deviceMemory <= 4 ? 4096 : 8192)
  let texture
  return {
    async load(photo, signal) {
      gl.deleteTexture(texture)
      texture = null
      let file = photo.file
      if (!file) {
        const response = await fetch(photo.url, { signal })
        if (!response.ok) throw Error('未能读取全景原片')
        file = await response.blob()
      }
      signal.throwIfAborted()
      const bitmap = await createImageBitmap(file, { resizeWidth:Math.min(limit, photo.width), resizeQuality:'high' })
      try {
        signal.throwIfAborted()
        if (bitmap.width !== bitmap.height * 2) throw Error('全景原片不是完整的 2:1 比例')
        texture = gl.createTexture()
        gl.bindTexture(gl.TEXTURE_2D, texture)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,bitmap)
        gl.generateMipmap(gl.TEXTURE_2D)
        if (gl.getError() !== gl.NO_ERROR) throw Error('显存不足，请使用较小的全景照片')
      } finally { bitmap.close() }
    },
    draw(yaw, pitch, zoom) {
      if (!texture) return
      const w = canvas.clientWidth, h = canvas.clientHeight
      if (!w || !h) return
      const dpr = Math.min(devicePixelRatio, 1.6, 3200 / Math.max(w,h))
      if (canvas.width !== Math.round(w*dpr)) canvas.width = Math.round(w*dpr)
      if (canvas.height !== Math.round(h*dpr)) canvas.height = Math.round(h*dpr)
      gl.viewport(0,0,canvas.width,canvas.height)
      const unit = 1.15 / (Math.hypot(w,h)*zoom)
      surface.draw(() => gl.uniform4f(camera,w*unit,h*unit,yaw*Math.PI/180,pitch*Math.PI/180))
    },
    dispose() {
      gl.deleteTexture(texture)
      surface.dispose()
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    },
  }
}

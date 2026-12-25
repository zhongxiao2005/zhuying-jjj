import { grid, loadGrid } from './terrainGrid.js'
import { mesh } from './glMesh.js'

const quad = new Float32Array([0,0, 1,0, 0,1, 0,1, 1,0, 1,1])
const atlasVertex = `
  layout(location=0) in vec2 pos;
  out vec2 uv;
  void main() {
    uv = pos;
    gl_Position = vec4(pos * 2.0 - 1.0, 0., 1.);
  }`

// 混合原始细坡面和大尺度坡向，远景下也能区分相邻山脊。沿光线逐步扩大步长，
// 检查前方山脊的遮挡，近处的山投下较清晰的影子，远处逐渐柔化。
const lightFragment = `
  uniform sampler2D dem;
  uniform vec3 sun;
  uniform float daylight;
  uniform float relief;
  in vec2 uv;
  out vec4 color;
  float heightAt(vec2 p, float level) {
    float h = textureLod(dem,p,level).r;
    return 3000.0*h*h;
  }
  vec2 gradient(vec2 stepUV, float level, float spacing) {
    vec2 dx = vec2(stepUV.x,0.), dy = vec2(0.,stepUV.y);
    return vec2(heightAt(uv+dx,level) - heightAt(uv-dx,level),
                heightAt(uv+dy,level) - heightAt(uv-dy,level)) / (2.0*spacing);
  }
  void main() {
    vec2 px = 1.0 / vec2(textureSize(dem,0));
    float m = 1222.99 / cosh(6.2831853 * (0.5 - (47.0 + uv.y*4.0)/128.0));
    float h = heightAt(uv,0.0);
    vec2 slope = mix(gradient(px,0.0,m), gradient(px*3.,1.7,3.*m),0.34);
    float valley = clamp((heightAt(uv,2.8)-h)/420.,0.,1.);
    float crest = clamp((h-heightAt(uv,3.6))/650.,0.,1.);
    vec3 normal = normalize(vec3(-slope * relief,1.0));
    float facing = dot(normal,sun) - sun.z;
    vec2 towardSun = normalize(sun.xy);
    float shadow = 0.;
    float dist = 1.1;
    float raySlope = sun.z / max(length(sun.xy),0.01);
    for(int i=0; i<14; ++i) {
      vec2 p = uv + towardSun * dist * px;
      if (any(lessThan(p,vec2(0.))) || any(greaterThan(p,vec2(1.)))) break;
      float blocker = heightAt(p,max(0.4,log2(dist)-1.7));
      float delta = (blocker-h) * relief - dist*m*raySlope;
      shadow = max(shadow,smoothstep(0., 650. + 120.*dist, delta));
      dist *= 1.34;
    }
    float dark = clamp(0.32*shadow + 0.24*valley - 0.32*min(facing,0.),0.,0.57);
    float bright = max(0.,0.77*facing + 0.39*crest) * (1.-0.74*shadow);
    vec3 sky = mix(vec3(0.105,0.158,0.25),vec3(0.10,0.15,0.22), daylight);
    vec3 warm = mix(vec3(0.98,0.93,0.81),vec3(1.,0.86,0.60), daylight);
    color = vec4(sky*dark + warm*bright, min(0.8,dark+bright));
  }`

const tileVertex = `
  layout(location=0) in vec2 pos;
  uniform vec4 rect;
  out vec2 uv;
  void main(){
    uv = rect.xy + pos*rect.zw;
    gl_Position = vec4(pos.x*2.-1.,1.-pos.y*2.,0.,1.);
  }`
const tileFragment = `
  uniform sampler2D lighting;
  uniform float opacity;
  in vec2 uv;
  out vec4 color;
  void main(){
    // 低级别瓦片可能只有一部分落在高程图内。禁止把边缘像素拉伸到图外。
    if (any(lessThan(uv,vec2(0.))) || any(greaterThan(uv,vec2(1.)))) discard;
    color = texture(lighting,uv) * opacity;
  }`

function texture(gl, pixels) {
  const t = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D,t)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,pixels ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR)
  gl.texImage2D(gl.TEXTURE_2D,0,pixels ? gl.R8 : gl.RGBA8,grid.width,grid.height,0,
    pixels ? gl.RED : gl.RGBA,gl.UNSIGNED_BYTE,pixels)
  if (pixels) gl.generateMipmap(gl.TEXTURE_2D)
  return t
}

// 每次光向变化仅计算一张 768×1024 的光照贴图，旋转和平移复用缓存。
export function terrainLight() {
  let map, atlas, tile, rect, direction, day, relief, scale, input, output, fbo
  let samples, key, sun, amount, enabled, opacity, blend, dirty = true
  function bake(gl, width, height) {
    const old = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,fbo)
    gl.viewport(0,0,grid.width,grid.height)
    gl.disable(gl.BLEND)
    gl.bindTexture(gl.TEXTURE_2D,input)
    atlas.draw(() => {
      gl.uniform3fv(direction,sun)
      gl.uniform1f(day,amount)
      gl.uniform1f(relief,scale)
    })
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,old)
    gl.viewport(0,0,width,height)
    gl.enable(gl.BLEND)
    dirty = false
  }
  return {
    type:'custom', id:'sun-relief', terrainTileRevision:0, render() {},
    update(on, az, alt, exaggeration, weight = 1) {
      // 关闭时只需首次清掉旧光照。之后拨动时间轴不应让地形纹理缓存失效。
      if (!on && !enabled) return
      // 地图辅助光：夜间仍可辨认山脊，放大高程时限制阴影长度。
      const azimuth = alt < 0 ? 239 : Math.round(az)
      const altitude = alt < 0 ? 28 : Math.min(65,14+Math.round(alt)*0.8)
      scale = Math.min(7, exaggeration)
      const next = [on,azimuth,altitude,alt<0,scale].join('/')
      if (key === next && blend === weight) return
      blend = weight
      if (key !== next) {
        key = next
        const a = azimuth * Math.PI/180, b = altitude * Math.PI/180
        sun = [Math.sin(a)*Math.cos(b),-Math.cos(a)*Math.cos(b),Math.sin(b)]
        amount = alt < 0 ? 0 : 1
        enabled = on
        dirty = true
      }
      this.terrainTileRevision++
      map?.triggerRepaint()
    },
    onAdd(instance,gl) {
      map = instance
      atlas = mesh(gl,atlasVertex,lightFragment)
      tile = mesh(gl,tileVertex,tileFragment)
      atlas.upload(quad,2)
      tile.upload(quad,2)
      direction = atlas.uniform('sun')
      day = atlas.uniform('daylight')
      relief = atlas.uniform('relief')
      rect = tile.uniform('rect')
      opacity = tile.uniform('opacity')
      loadGrid().then(levels => {
        if (!map) return
        // 用平方根编码给平原和山麓保留更多精度，只用于着色。
        samples = Uint8Array.from(levels[grid.zoom].values,h=>Math.round(255*Math.sqrt(h/3000)))
        if (!enabled) return
        this.terrainTileRevision++
        map.triggerRepaint()
      }).catch(() => console.warn('区域高程不可用，保留在线地形'))
    },
    renderToTerrainTile(gl,{tileID,width,height}) {
      if (!samples || !enabled) return
      const {x,y,z} = tileID.canonical
      const s = 2**(grid.zoom-z)
      const u = x*s-grid.x, v = y*s-grid.y
      if (u+s<=0 || v+s<=0 || u>=3 || v>=4) return
      gl.activeTexture(gl.TEXTURE0)
      if (!input) {
        input = texture(gl,samples)
        output = texture(gl,null)
        fbo = gl.createFramebuffer()
        const old = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,fbo)
        gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,output,0)
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,old)
      }
      if (dirty) bake(gl,width,height)
      gl.bindTexture(gl.TEXTURE_2D,output)
      tile.draw(() => {
        gl.uniform4f(rect,u/3,v/4,s/3,s/4)
        gl.uniform1f(opacity,blend)
      })
    },
    onRemove(instance,gl) {
      map = null
      atlas.dispose()
      tile.dispose()
      gl.deleteTexture(input)
      gl.deleteTexture(output)
      gl.deleteFramebuffer(fbo)
    },
  }
}

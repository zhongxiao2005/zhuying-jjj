import { beijingCenter } from './beijing.js'
import { MercatorCoordinate } from 'maplibre-gl'
import { mesh } from './glMesh.js'
import { cloudTriangles, cloudZoomLimit } from './cloudLayer.js'
import { maxSlices, strideM, volumePixels, volumeRows } from './cloudVolumeData.js'
import { sunlight } from './solar.js'
import { fyShader, fyTexture } from './fy4b.js'

// 按海拔由低到高做体积分，倾斜时每一层有独立视差。云体只读地形深度，
// 不写入地图的拾取/遮挡缓冲，视线与山体相交后的样本由深度测试丢弃。
const vertex = `
  layout(location=0) in vec2 xy;
  uniform mat4 matrix;
  uniform vec3 slices[${maxSlices}];
  uniform float unit;
  flat out vec2 counts;
  out vec3 position;
  void main() {
    vec3 row = slices[gl_InstanceID];
    float z = row.x + .5;
    counts = row.yz;
    gl_Position = matrix * vec4(xy, z * unit, 1.);
    position = vec3(xy, z);
  }`

const fragment = `
  uniform highp sampler3D massA, massB, grain;
  uniform highp sampler2D observed;
  uniform float observationWeight;
  uniform vec2 depths;
  uniform float phase;
  uniform vec4 axis;
  uniform vec3 light;
  uniform float thickness;
  flat in vec2 counts;
  in vec3 position;
  out vec4 color;
  ${fyShader}
  // 只衰减已有的预报体素，云检测不能反推厚度。可疑、缺测、无可靠高度时均不修改。
  float observedFactor(vec2 ll) {
    if (observationWeight <= 0.) return 1.;
    vec2 st = fyUV(ll);
    if (any(lessThan(st,vec2(0.))) || any(greaterThanEqual(st,vec2(1.)))) return 1.;
    vec3 sampleRGB = round(texture(observed,st).rgb*255.);
    if (sampleRGB.r == 3.) return 1. - observationWeight * .94;
    float topM = sampleRGB.g * 256. + sampleRGB.b;
    if (sampleRGB.r != 0. || topM <= 0.) return 1.;
    return 1. - observationWeight * smoothstep(topM, topM + 600., position.z * ${strideM}.);
  }
  void main() {
    vec2 ll = vec2(360. * position.x - 180., degrees(atan(sinh((.5 - position.y) * 6.2831853))));
    vec2 uv = ll * axis.xy + axis.zw;
    // 两帧的最高气压面可能相差数百米。按同一绝对高度取样，超出一帧上界时该帧不贡献。
    vec2 a = counts.x > 0. && position.z < depths.x ? texture(massA, vec3(uv, position.z/depths.x)).rg : vec2(0.);
    vec2 b = phase > 0. && counts.y > 0. && position.z < depths.y ? texture(massB, vec3(uv, position.z/depths.y)).rg : vec2(0.);
    vec2 weight = vec2(1.-phase,phase) * vec2(a.x,b.x);
    vec2 data = vec2(weight.x+weight.y, dot(weight,vec2(a.y,b.y))/max(weight.x+weight.y,.00001));
    if (data.x < .005) discard;
    // 纹理锚定地理位置，缩放或转向不跟随屏幕游动。只调制已有水凝物的体素。
    vec3 q = vec3(uv * vec2(.63,.78), position.z / 960.);
    float billow = texture(grain,q).r;
    float n = billow * .52 + texture(grain,q*2.41).r * .29
            + texture(grain,q*6.07).r * .19;
    float density = dot(weight,counts) * smoothstep(.43,.77,n + .20*data.x) * observedFactor(ll);
    float alpha = 1. - exp(-density * thickness);
    if (alpha < .0005) discard;
    // 上方透光率给出深浅，邻近朝光侧的密度差提供体积明暗。
    float lit = texture(grain, q + light * .009).r;
    float shade = clamp(data.y * .94 + .03 + (billow-lit) * .98, 0., 1.);
    vec3 rgb = mix(vec3(.24,.33,.49),vec3(1.,.99,.96),shade);
    rgb *= mix(vec3(.81,.89,1.),vec3(1.),smoothstep(-.35,.4,light.z));
    color = vec4(rgb * alpha, alpha);
  }`

function upload(gl, texture, w, h, d, pixels, repeat, reuse = false) {
  gl.bindTexture(gl.TEXTURE_3D, texture)
  if (reuse) {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT,1)
    gl.texSubImage3D(gl.TEXTURE_3D,0,0,0,0,w,h,d,gl.RG,gl.UNSIGNED_BYTE,pixels)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT,4)
    return
  }
  for (const param of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R])
    gl.texParameteri(gl.TEXTURE_3D, param, repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT,1)
  gl.texImage3D(gl.TEXTURE_3D,0,repeat ? gl.R8 : gl.RG8,w,h,d,0,repeat ? gl.RED : gl.RG,gl.UNSIGNED_BYTE,pixels)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT,4)
}

// 固定种子的三维细节，不用于气象数值、云区范围和高度计算。
function noise() {
  const pixels = new Uint8Array(64**3)
  let state = 83
  for (let i=0; i<pixels.length; i++) {
    state = (Math.imul(state,1664525) + 1013904223) >>> 0
    pixels[i] = state >>> 24
  }
  return pixels
}

// 高度标尺与体素共用同一帧的矩阵和米制倍率。地图的 project 默认只返回地面坐标。
function projector(map, m, unit) {
  const { clientWidth:w, clientHeight:h } = map.getContainer()
  return ({lng,lat,samples}) => {
    const {x,y} = MercatorCoordinate.fromLngLat({lng,lat})
    const base = map.project([lng,lat])
    const dots = []
    for (const {height} of samples) {
      const z = height*unit
      const clip = m[3]*x + m[7]*y + m[11]*z + m[15]
      if (clip <= 0) continue
      dots.push({ x:w/2*(1+(m[0]*x+m[4]*y+m[8]*z+m[12])/clip),
        y:h/2*(1-(m[1]*x+m[5]*y+m[9]*z+m[13])/clip) })
    }
    return dots.length ? {base,dots,top:dots.at(-1)} : null
  }
}

// 俯仰和地形倍率都会改变相机离开云顶的距离。接近剖面上界时淡出，
// 避免镜头钻进云体后把相机上方的层次也按从下往上顺序合成。
export function volumeFade(map) {
  const zoom = map.getZoom()
  const meters = MercatorCoordinate.fromLngLat(map.getCenter()).meterInMercatorCoordinateUnits()
  const focal = map.getContainer().clientHeight / (2*Math.tan(map.getVerticalFieldOfView()*Math.PI/360))
  const height = focal * Math.cos(map.getPitch()*Math.PI/180) /
    (512 * 2**zoom * meters * (map.getTerrain()?.exaggeration || 1))
  return Math.max(0, Math.min(1,(height-14000)/8000,(cloudZoomLimit-zoom)/2.5))
}

export function cloudVolume(rim, onError, setProjection) {
  let map, plane, first, second, grain, uniforms, overlay, current, refinement
  let observed, uploaded, uploadedRows, triangles
  // 往返拖动时保留各帧最近使用的一种高度分段，随前端有界缓存一起释放。
  const volumes = new WeakMap()
  function prepare(gl, slot, profile, band) {
    if (slot.profile === profile && slot.band === band) return
    let pixels = volumes.get(profile)
    if (pixels?.band !== band) {
      pixels = {band, ...volumePixels(profile,band)}
      volumes.set(profile,pixels)
    }
    // 纯晴空帧也要覆盖旧纹理，否则转晴时会混入先前的云层。
    gl.activeTexture(gl.TEXTURE0)
    const reuse = slot.depth === pixels.depth && slot.profile.width === profile.width && slot.profile.height === profile.height
    upload(gl,slot.texture,profile.width,profile.height,pixels.depth,pixels.bytes,false,reuse)
    gl.bindTexture(gl.TEXTURE_3D,null)
    Object.assign(slot,{profile,band,depth:pixels.depth,axis:pixels.axis,slices:pixels.slices})
  }
  function moved() {
    // Alt 旋转使用连续 jumpTo，每次触发绘制时 isMoving() 已为 false。
    refineAfter(110)
  }
  function refineAfter(delay) {
    clearTimeout(refinement)
    refinement = setTimeout(() => { refinement = null; map?.triggerRepaint() },delay)
  }
  return {
    id:'weather-volume', type:'custom', renderingMode:'3d',
    onAdd(instance, gl) {
      map = instance
      current = uploaded = uploadedRows = null
      plane = mesh(gl,vertex,fragment)
      plane.upload(triangles ??= cloudTriangles(rim),2)
      const names = ['matrix','slices','unit','depths','massA','massB','phase','grain','axis','thickness','light',
        'observed','observationWeight']
      uniforms = Object.fromEntries(names.map(k => [k,plane.uniform(k)]))
      first = {texture:gl.createTexture()}
      second = {texture:gl.createTexture()}
      grain = gl.createTexture()
      gl.activeTexture(gl.TEXTURE0)
      upload(gl,grain,64,64,64,noise(),true)
      gl.bindTexture(gl.TEXTURE_3D,null)
      // WebGL 即使跳过采样分支也要求完整的纹理且不能与 sampler3D 共用单元。
      observed = gl.createTexture()
      gl.bindTexture(gl.TEXTURE_2D,observed)
      for (const key of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
        gl.texParameteri(gl.TEXTURE_2D,key,gl.NEAREST)
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([4,0,0,255]))
      gl.bindTexture(gl.TEXTURE_2D,null)
      map.on('move',moved)
    },
    update(value) {
      // 连续播放或拖动时保持预览采样，稳定后再恢复全部 125 米切片。
      if (overlay && (overlay.a.t !== value.a.t || overlay.mix !== value.mix)) refineAfter(240)
      overlay = value
      map.triggerRepaint()
    },
    render(gl, { defaultProjectionData }) {
      const terrain = map.getTerrain()
      const fade = volumeFade(map)
      if (!terrain || !overlay?.opacity || fade <= 0) return setProjection(null)
      const {profile, band, opacity, from = profile, to = profile, fusion} = overlay
      const phase = from === to ? 0 : overlay.mix
      if (current?.from !== from || current.to !== to || current.band !== band) {
        try {
          // 在两个相邻时次内滑动只改混合权重。跨过边界时复用相邻帧的显存。
          if (first.profile !== from && (second.profile === from || first.profile === to))
            [first,second] = [second,first]
          prepare(gl,first,from,band)
          if (from !== to) prepare(gl,second,to,band)
          const end = from === to ? first.slices : second.slices
          current = {from,to,band,full:volumeRows(first.slices,end),preview:volumeRows(first.slices,end,true)}
        } catch (error) {
          overlay = null
          onError(error.message)
          return
        }
      }
      const rows = refinement || map.isMoving() ? current.preview : current.full
      if (!rows.length) return setProjection(null)
      const next = from === to ? first : second
      const {sunAz,sunAlt} = sunlight(beijingCenter,from.t + phase*(to.t-from.t))
      const az = sunAz*Math.PI/180
      const light = [Math.sin(az),-Math.cos(az),Math.max(-.4,Math.min(.45,sunAlt/18))]
      const meters = MercatorCoordinate.fromLngLat(map.getCenter()).meterInMercatorCoordinateUnits()
      setProjection(projector(map,defaultProjectionData.mainMatrix,meters*terrain.exaggeration))
      // 拖动时降低积分次数，光程按采样步长与俯仰角修正，静止后恢复全部体素。
      const cos = Math.max(.32, Math.cos(map.getPitch()*Math.PI/180))
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_3D,first.texture)
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_3D,next.texture)
      gl.activeTexture(gl.TEXTURE2)
      gl.bindTexture(gl.TEXTURE_3D,grain)
      gl.depthMask(false)
      try {
        gl.activeTexture(gl.TEXTURE3)
        gl.bindTexture(gl.TEXTURE_2D,observed)
        if (fusion && uploaded !== fusion.frame) {
          const frame = fusion.frame
          gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,frame.width,frame.height,0,gl.RGBA,gl.UNSIGNED_BYTE,fyTexture(frame))
          uploaded = frame
        }
        plane.draw(() => {
          gl.uniformMatrix4fv(uniforms.matrix,false,defaultProjectionData.mainMatrix)
          if (uploadedRows !== rows) {
            gl.uniform3fv(uniforms.slices,rows)
            uploadedRows = rows
          }
          gl.uniform1f(uniforms.unit,meters*terrain.exaggeration*strideM)
          gl.uniform2f(uniforms.depths,first.depth,next.depth)
          gl.uniform1i(uniforms.massA,0)
          gl.uniform1i(uniforms.massB,1)
          gl.uniform1f(uniforms.phase,phase)
          gl.uniform1i(uniforms.grain,2)
          gl.uniform1i(uniforms.observed,3)
          gl.uniform1f(uniforms.observationWeight,fusion?.weight ?? 0)
          gl.uniform4fv(uniforms.axis,first.axis)
          gl.uniform3fv(uniforms.light,light)
          gl.uniform1f(uniforms.thickness,strideM/970 * opacity*opacity * fade / cos)
        },0,undefined,rows.length/3)
      } finally {
        gl.depthMask(true)
        gl.bindTexture(gl.TEXTURE_2D,null)
        gl.activeTexture(gl.TEXTURE2)
        gl.bindTexture(gl.TEXTURE_3D,null)
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_3D,null)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_3D,null)
      }
    },
    onRemove(instance,gl) {
      clearTimeout(refinement)
      refinement = null
      instance.off('move',moved)
      setProjection(null)
      plane?.dispose()
      gl.deleteTexture(first.texture)
      gl.deleteTexture(second.texture)
      gl.deleteTexture(grain)
      gl.deleteTexture(observed)
      observed = uploaded = uploadedRows = null
      map = plane = first = second = grain = uniforms = overlay = current = null
    },
  }
}

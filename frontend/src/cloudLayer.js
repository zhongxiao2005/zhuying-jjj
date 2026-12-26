import earcut from 'earcut'
import { mesh } from './glMesh.js'
import { forecastScale, infraredScale, stackedColors } from './cloudStyle.js'
import { fyLegend, fyShader, fyTexture } from './fy4b.js'

// 红外采用卫星图自身的透明度，仅表达影像强弱。预报的四个通道独立保存，
// 总云量用原始字段，低、中、高云互相重叠时不能加和。
const bands = ['total', 'low', 'mid', 'high']
export const cloudZoomLimit = 11.5

function fyRamp(layer, alpha) {
  const ramp = new Float32Array(6*4)
  fyLegend(layer).forEach(([color], i) => {
    if (!alpha[i]) return
    const rgb = color.slice(1).match(/../g).map(byte => parseInt(byte,16)/255)
    ramp.set([...rgb,alpha[i]],4*i)
  })
  return ramp
}
const maskRamp = fyRamp('fyMask',[.98,.87,.48,0,.72])
const topRamp = fyRamp('fyTop',[.98,.98,.98,.98,.66,.72])

// 每个陆块单独剖分，绝不让海岛和陆地之间的海面参与绘制。
export function cloudTriangles(rim) {
  const result = []
  for (const ring of rim) {
    const xy = ring.slice(0, -1).flatMap(({x, y}) => [x, y])
    for (const index of earcut(xy)) result.push(xy[2 * index], xy[2 * index + 1])
  }
  return new Float32Array(result)
}

export function cloudPixels(frame) {
  const {width, height, bounds, ir} = frame
  const [w, s, e, n] = bounds ?? []
  if (![width, height].every(v => Number.isInteger(v) && v > 1 && v <= 1024) ||
      bounds?.length !== 4 || !bounds.every(Number.isFinite) || w >= e || s >= n) throw Error('云图范围异常')
  const size = width * height
  const bytes = new Uint8Array(size * 4)
  const fields = ir ? [ir] : bands.map(name => frame[name])
  const max = ir ? 255 : 100
  for (const [channel, data] of fields.entries()) {
    if (data?.length !== size) throw Error('云图不完整')
    for (let i = 0; i < size; i++) {
      const value = data[i]
      if (!Number.isFinite(value) || value < 0 || value > max) throw Error('云图像元异常')
      bytes[i * 4 + channel] = Math.round(value * 255 / max)
    }
  }
  // bounds 给出格点中心而非栅格外缘。首行在北侧，南纬方向 v 增大。
  const dx = (width - 1) / (width * (e - w))
  const dy = (height - 1) / (height * (s - n))
  return { bytes, axis: [dx, dy, 0.5 / width - w * dx, 0.5 / height - n * dy] }
}

const vertex = `
  layout(location=0) in vec2 xy;
  uniform mat4 matrix;
  uniform vec3 tile;
  out vec2 mercator;
  void main() {
    mercator = xy;
    if (tile.z > 0.) {
      vec2 pos = (xy * tile.z - tile.xy) * 2.0 - 1.0;
      gl_Position = vec4(pos.x, -pos.y, 0., 1.);
    } else {
      gl_Position = matrix * vec4(xy, 0., 1.);
    }
  }`

const fragment = `
  uniform highp sampler2D frameA, frameB;
  uniform vec4 axisA, axisB;
  uniform float phase, opacity;
  uniform vec4 ramp[6];
  uniform float stops[6];
  uniform vec3 heights[3];
  uniform int channel;
  in vec2 mercator;
  out vec4 color;
  ${fyShader}
  // 只在跨越分级线的像素上画细边界，整片等值的格网不能被误画成线。
  float lineAt(float x, float level, float width) {
    if (width < .00001) return 0.;
    return 1. - smoothstep(.15, .95, abs(x - level) / width);
  }
  void main() {
    // 先反算纬度。卫星原生格网需再转换为扫描角，旧红外图和预报按经纬度等距排列。
    vec2 ll = vec2(360. * mercator.x - 180., degrees(atan(sinh((.5 - mercator.y) * 6.2831853))));
    if (channel == 5 || channel == 6) {
      vec2 st = fyUV(ll);
      if (any(lessThan(st,vec2(0.))) || any(greaterThanEqual(st,vec2(1.)))) discard;
      ivec3 pixel = ivec3(round(texture(frameA,st).rgb * 255.));
      int category = pixel.r;
      if (category == 3 || (channel == 6 && category == 2)) discard;
      if (channel == 6) {
        int metres = pixel.g * 256 + pixel.b;
        category = category == 4 ? 5 : metres == 0 ? 4 :
          metres < 1000 ? 0 : metres < 2000 ? 1 : metres < 6000 ? 2 : 3;
      }
      vec4 shade = ramp[category];
      color = vec4(shade.rgb,1.) * (opacity * shade.a);
      return;
    }
    vec4 uv = ll.xyxy * vec4(axisA.xy, axisB.xy) + vec4(axisA.zw, axisB.zw);
    if (any(lessThan(uv, vec4(0.))) || any(greaterThan(uv, vec4(1.)))) discard;
    vec4 data = mix(texture(frameA, uv.xy), texture(frameB, uv.zw), phase);
    vec4 ink = ramp[0];
    float value;
    if (channel == 4) {
      // 叠加按三层相对强弱混色。亮度取单层最大值，不累加百分比，也不让后画的高云盖住低云。
      vec3 w = data.gba;
      value = max(max(w.x, w.y), w.z);
      w *= w;
      vec3 hue = (heights[0]*w.x + heights[1]*w.y + heights[2]*w.z) / max(dot(w,vec3(1.)), .00001);
      float strength = sqrt(value);
      ink = mix(ink, vec4(hue,.97), strength);
    } else {
      value = data[max(channel, 0)];
      for (int i = 1; i < 6; i++) {
        float t = clamp((value - stops[i-1]) / (stops[i] - stops[i-1]), 0., 1.);
        ink = mix(ink, ramp[i], t);
      }
    }
    float width = min(fwidth(value), .08);
    float line = max(lineAt(value, stops[3], width), lineAt(value, stops[4], width));
    line = max(line, lineAt(value, stops[2], width) * (channel < 0 ? .36 : 1.));
    if (channel >= 0) line = max(line, .6 * lineAt(value, stops[1], width));
    ink.rgb = mix(ink.rgb, vec3(.91,.98,1.), .75 * line);
    float alpha = opacity * ink.a;
    color = vec4(ink.rgb * alpha, alpha);
  }`

function bindFrame(gl, slot, index, frame, fy = false) {
  gl.activeTexture(gl.TEXTURE0 + index)
  gl.bindTexture(gl.TEXTURE_2D, slot.texture)
  if (frame === slot.frame) return
  const { bytes, axis } = fy ? {bytes:fyTexture(frame)} : cloudPixels(frame)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, fy ? gl.NEAREST : gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, fy ? gl.NEAREST : gl.LINEAR)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, frame.width, frame.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes)
  slot.frame = frame
  slot.axis = axis
}

export function cloudLayer(rim, onError) {
  let map, plane, uniforms, first, second, overlay
  let fade = 1
  // 三维随地形瓦片合成且位于市界裁剪之前。保持原地理位置，避免山峰遮云或俯视时边缘错位。
  // 二维直接在地图平面绘制，同样按市界剖分。
  const clouds = {
    id: 'weather-clouds', type: 'custom', terrainTileRevision:0,
    onAdd(instance, gl) {
      map = instance
      plane = mesh(gl, vertex, fragment)
      plane.upload(cloudTriangles(rim), 2)
      const keys = ['matrix', 'frameA', 'frameB', 'axisA', 'axisB', 'phase', 'opacity', 'tile', 'channel',
        'ramp', 'stops', 'heights']
      uniforms = Object.fromEntries(keys.map(key => [key, plane.uniform(key)]))
      first = {texture: gl.createTexture()}
      second = {texture: gl.createTexture()}
    },
    update(value) {
      overlay = value
      this.terrainTileRevision++
      this.zoom(map.getZoom())
      map?.triggerRepaint()
    },
    zoom(z) {
      // 仅在区域图向近景过渡时刷新合成缓存，平移、旋转和整区缩放不重复绘制。
      const weight = Math.min(1, Math.max(0, Math.round((cloudZoomLimit - z)*8)/20))
      if (fade !== weight) {
        fade = weight
        this.terrainTileRevision++
      }
    },
    render(gl, {defaultProjectionData}) {
      if (!map.getTerrain()) draw(gl, null, defaultProjectionData.mainMatrix)
    },
    renderToTerrainTile(gl, {tileID}) {
      draw(gl, tileID.canonical)
    },
    onRemove(instance, gl) {
      plane.dispose()
      gl.deleteTexture(first.texture)
      gl.deleteTexture(second.texture)
      map = plane = uniforms = first = second = overlay = null
    },
  }
  return clouds

  function draw(gl, tile, matrix) {
    if (!overlay || fade <= 0 || overlay.opacity <= 0) return
    const {a, layer, mix = 0, opacity} = overlay
    const b = overlay.b ?? a
    const stackedView = layer === 'layers'
    const fy = layer === 'fyMask' || layer === 'fyTop'
    if ((!fy && !stackedView && layer !== 'ir' && !bands.includes(layer)) || !a ||
        (fy && (a !== b || mix !== 0)) || fy !== !!a.mask || fy !== !!b.mask ||
        (layer === 'ir') !== !!a.ir || !!a.ir !== !!b.ir) {
      overlay = null
      onError('云图数据与所选图层不符')
      return
    }
    // 前后拖动时复用已驻留的相邻帧。播放中的多数帧只更新混合权重。
    if (first.frame !== a && (second.frame === a || first.frame === b)) [first, second] = [second, first]
    try {
      bindFrame(gl, first, 0, a, fy)
      if (a !== b) bindFrame(gl, second, 1, b)
    } catch (error) {
      overlay = null
      onError(error.message)
      return
    }
    const scale = layer === 'ir' ? infraredScale : forecastScale
    gl.disable(gl.DEPTH_TEST)
    plane.draw(() => {
      if (tile) gl.uniform3f(uniforms.tile, tile.x, tile.y, 2**tile.z)
      else {
        gl.uniform3f(uniforms.tile, 0, 0, 0)
        gl.uniformMatrix4fv(uniforms.matrix, false, matrix)
      }
      gl.uniform1i(uniforms.frameA, 0)
      gl.uniform1i(uniforms.frameB, a === b ? 0 : 1)
      gl.uniform1f(uniforms.opacity, opacity * fade)
      if (fy) {
        gl.uniform1i(uniforms.channel, layer === 'fyMask' ? 5 : 6)
        gl.uniform4fv(uniforms.ramp, layer === 'fyMask' ? maskRamp : topRamp)
        return
      }
      gl.uniform4fv(uniforms.axisA, first.axis)
      gl.uniform4fv(uniforms.axisB, a === b ? first.axis : second.axis)
      gl.uniform1f(uniforms.phase, Math.max(0, Math.min(1, mix)))
      // -1 红外取红通道，0–3 预报各层，4 合成。
      gl.uniform1i(uniforms.channel, stackedView ? 4 : bands.indexOf(layer))
      gl.uniform4fv(uniforms.ramp, scale.ramp)
      gl.uniform1fv(uniforms.stops, scale.stops)
      gl.uniform3fv(uniforms.heights, stackedColors)
    })
  }
}

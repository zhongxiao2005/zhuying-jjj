import test from 'node:test'
import assert from 'node:assert/strict'
import { cloudVolume } from '../src/cloudVolume.js'
import {
  isValidProfile, prepareProfile, sampleVolume, volumeSummary, volumeColumn, volumePixels, volumeRows, strideM, maxSlices,
} from '../src/cloudVolumeData.js'

const run = Date.parse('2026-12-22T18:00:00Z')
const pressures = [1000,950,900,850,800,700,600,500,400,300,250,200]
const heights = [250,500,1000,1500,2000,3000,4000,5000,6000,8000,10000,12000]

// 顺序为西北、东北、西南、东南。默认网格的东南角 (116.625,39.5) 在北京市外。
function profile(bounds = [116.375,39.5,116.625,40]) {
  const levels = pressures.map((hpa,k) => ({hpa,height:Array(4).fill(heights[k]),water:[0,0,0,0]}))
  return {run,t:run + 6 * 3600_000,width:2,height:2,bounds,levels}
}

function voxel(volume, slice, cell = 0) {
  const offset = 2 * (4 * slice + cell)
  return [...volume.bytes.subarray(offset,offset+2)]
}

test('按剖面和高度分段复用范围与零星样本，初次加载地表后重新计算', async () => {
  const p = profile([116.4552498,39.9093412,116.4555931,39.9096046])
  p.levels[2].water[0] = 36
  const summary = volumeSummary(p)
  const peak = volumeColumn(p,'all')
  assert.equal(summary.min,1000)
  assert.equal(peak.samples[0].water,36)
  assert.equal(volumeSummary(p),summary)
  assert.equal(volumeColumn(p,'all'),peak)
  assert.equal(volumeColumn(p,'high'),null)
  await prepareProfile(p,{zoom:12,x:3373,y:1552,width:2,height:2,values:[1500,0,0,0]})
  assert.equal(volumeSummary(p),null)
  assert.equal(volumeColumn(p,'all'),null)
})

test('预览切片锚定海拔，相邻时次替换时不偏移，保留薄云和真实积分步数', () => {
  function samples(rows, channel) {
    const result = []
    for (let i=0; i<rows.length; i+=3)
      if (rows[i+channel]) result.push([rows[i],rows[i+channel]])
    return result
  }
  const heights = [0,2,4, ...Array.from({length:27},(_,i) => 18+i),159]
  const previous = volumeRows([5,6,8],heights,true)
  const next = volumeRows(heights,[0,1,2,55,66,140],true)
  const preview = samples(previous,2)
  assert.deepEqual(preview,samples(next,1))
  assert.deepEqual(preview,samples(volumeRows(heights,heights,true),1))
  assert.deepEqual(preview.slice(0,3),[[0,1],[2,1],[4,1]])
  assert.deepEqual(preview.at(-1),[159,1])
  assert.equal(preview.reduce((n,[,count]) => n+count,0), heights.length)
  assert.deepEqual(samples(volumeRows(heights),1),heights.map(h => [h,1]))
  assert.equal(volumeRows([],[]).length,0)
})

test('连续 180 个分钟时刻只上传两个端点和一组预览切片，跨时次复用相邻纹理', () => {
  const a = profile(), b = profile(), c = profile()
  b.t += 10800000
  c.t = b.t + 10800000
  for (const level of a.levels) level.water.fill(20)
  for (const level of b.levels) level.water.fill(50)
  const uploads = [], slices = []
  const noop = () => {}
  const gl = new Proxy({
    getShaderParameter:() => true, getProgramParameter:() => true, getUniformLocation:(_,k) => k,
    texImage3D(...args) { if (args[2] === 'RG8') uploads.push(args.at(-1)) },
    texSubImage3D(...args) { uploads.push(args.at(-1)) },
    uniform3fv(key,values) { if (key === 'slices') slices.push(values) },
  }, { get(target,key) { return target[key] ?? (/^[A-Z]/.test(key) ? key : noop) } })
  const map = {
    on:noop, off:noop, triggerRepaint:noop, isMoving:() => true,
    getContainer:() => ({clientHeight:960,clientWidth:1440}), getCenter:() => ({lng:116,lat:39}),
    getVerticalFieldOfView:() => 45, getPitch:() => 40, getZoom:() => 5, getTerrain:() => ({exaggeration:7}),
  }
  const volume = cloudVolume([],assert.fail,noop)
  function draw(from,to,mix) {
    volume.update({a:from,b:to,from,to,profile:mix <= .5 ? from : to,mix,band:'all',opacity:.9})
    volume.render(gl,{defaultProjectionData:{ mainMatrix:[] }})
  }
  volume.onAdd(map,gl)
  try {
    for (let i=0; i<180; i++) draw(a,b,i/180)
    assert.equal(uploads.length,2)
    assert.equal(slices.length,1)
    draw(b,b,0)
    draw(b,c,.1)
    assert.equal(uploads.length,3)
    assert.ok(uploads[2].every(x => !x),'转晴的帧也必须清空纹理')
  } finally {
    volume.onRemove(map,gl)
  }
})

test('同一等压面按各格点自身高度定位，区外云水不进入摘要和体素', () => {
  const p = profile()
  for (const k of [1,2,3]) p.levels[k].height[1] += 250
  p.levels[2].water = [150,150,0,0]
  p.levels[10].water[3] = 50000
  assert.ok(isValidProfile(p))
  assert.deepEqual(volumeSummary(p),{min:1000,max:1250,count:2})
  assert.deepEqual(sampleVolume(p,'all',116.375,40),{min:1000,max:1000,count:1})
  assert.deepEqual(sampleVolume(p,'all',116.6,39.95),{min:1250,max:1250,count:1})
  assert.equal(sampleVolume(p,'all',116.375,39.5),null)
  assert.equal(sampleVolume(p,'all',118.1,40),null)
  assert.equal(sampleVolume(p,'all',116.625,39.5),null)
  assert.equal(volumeColumn(p,'all',{lng:116.625,lat:39.5}),null)
  assert.equal(volumeSummary(p,'high'),null)
  const v = volumePixels(p)
  const [sx,sy,ox,oy] = v.axis
  assert.deepEqual([116.375*sx+ox,40*sy+oy,116.625*sx+ox,39.5*sy+oy],[.25,.25,.75,.75])
  // 第一列有云的插值区间为 500–1500 m，第二列为 750–1750 m。
  assert.ok(voxel(v,4,0)[0] > 0)
  assert.deepEqual(voxel(v,4,1),[0,0])
  assert.deepEqual(voxel(v,13,0),[0,0])
  assert.ok(voxel(v,13,1)[0] > 0)
  for (let j = 0; j < v.depth; j++) assert.deepEqual(voxel(v,j,3),[0,0])
  assert.deepEqual(v.slices,[4,5,6,7,8,9,10,11,12,13])
})

test('本地 DEM 按格心和南北方向配准，剔除地下样本，保留地表及以上原始海拔', async () => {
  // z12 的 (3373,1552) 瓦片左上 2×2 个像元中心，四个格点均在北京境内。
  const p = profile([116.4552498,39.9093412,116.4555931,39.9096046])
  for (const k of [2,5]) p.levels[k].water.fill(150)
  const original = structuredClone(p)
  const dem = {zoom:12,x:3373,y:1552,width:2,height:2,values:new Uint16Array([0,1000,1120,3500])}
  assert.equal(await prepareProfile(p,dem),p)
  assert.deepEqual(p,original)
  assert.deepEqual(volumeSummary(p),{min:1000,max:3000,count:5})
  assert.deepEqual(sampleVolume(p,'all',p.bounds[0],p.bounds[1]),{min:3000,max:3000,count:1})
  assert.deepEqual(volumeColumn(p,'all',{lng:p.bounds[0],lat:p.bounds[1]}).samples,[{height:3000,water:150}])
  assert.equal(sampleVolume(p,'all',p.bounds[2],p.bounds[1]),null)
  const v = volumePixels(p)
  assert.ok(voxel(v,7,0)[0] > 0)
  assert.deepEqual(voxel(v,7,1),[0,0], '地表以下不能有插值残影')
  assert.ok(voxel(v,8,1)[0] > 0)
  assert.deepEqual(voxel(v,9,2),[0,0], '地下含水样本不能向上插值')
  assert.ok(voxel(v,23,2)[0] > 0)
  for (const j of v.slices) assert.deepEqual(voxel(v,j,3),[0,0])
})

test('稀疏提示指向区内最强格心，逐层读数保留上下分离的样本，不补造云底云顶', () => {
  const p = profile()
  p.levels[1].water = [10,20,30,50_000]
  p.levels[9].water[1] = 100
  const peak = {lng:116.625,lat:40,samples:[{height:500,water:20},{height:8000,water:100}]}
  assert.deepEqual(volumeColumn(p,'all'),peak)
  assert.deepEqual(volumeColumn(p,'all',{lng:116.6,lat:39.95}),peak)
  assert.deepEqual(volumeColumn(p,'low'),{lng:116.375,lat:39.5,samples:[{height:500,water:30}]})
  assert.equal(volumeColumn(p,'mid'),null)
  assert.equal(volumeColumn(p,'high',{lng:110,lat:38}),null)
  const dense = profile()
  for (const level of dense.levels) level.water.fill(100)
  assert.equal(volumeColumn(dense,'all'),null)
  assert.equal(volumeColumn(dense,'all',{lng:116.375,lat:40}).samples.length,12)
})

test('0、2000、6000 米按左闭右开划分，海拔上限 20000 米保留在高层', () => {
  const p = profile()
  for (const [k,h] of [[0,0],[3,1999],[4,2000],[7,5999],[8,6000],[11,20000]]) {
    p.levels[k].height[0] = h
    p.levels[k].water[0] = 150
  }
  assert.deepEqual(volumeSummary(p),{min:0,max:20000,count:6})
  for (const [band,min,max] of [['low',0,1999],['mid',2000,5999],['high',6000,20000]]) {
    assert.deepEqual(volumeSummary(p,band),{min,max,count:2})
    assert.deepEqual(sampleVolume(p,band,116.375,40),{min,max,count:2})
    const v = volumePixels(p,band)
    assert.equal(v.depth,maxSlices)
    assert.ok(v.slices.length > 0)
    for (const j of v.slices) {
      const z = (j + .5) * strideM
      assert.ok(z >= min && z <= max,band + ' 出现越界切片 ' + z)
    }
  }
})

test('连续零云水层保留无云间隙，上层云降低同柱下层透光率且不影响邻柱', () => {
  const p = profile()
  for (const k of [5,6]) p.levels[k].water = [150,150,0,0]
  for (const k of [10,11]) p.levels[k].water[0] = 150
  const v = volumePixels(p)
  assert.equal(v.depth * strideM,12000)
  assert.deepEqual(voxel(v,v.depth-1),[255,255])
  assert.deepEqual(voxel(v,v.depth-2),[255,Math.round(255 * Math.exp(-strideM / 1250))])
  for (let j = 5000 / strideM; j < 8000 / strideM; j++) {
    assert.deepEqual(voxel(v,j),[0,0])
    assert.ok(!v.slices.includes(j))
  }
  const lower = voxel(v,28,0)
  const neighbor = voxel(v,28,1)
  assert.equal(lower[0],neighbor[0])
  assert.ok(lower[0] > 0 && lower[1] < neighbor[1])
  const mid = volumePixels(p,'mid')
  assert.deepEqual(voxel(mid,28,0),voxel(mid,28,1))
})

test('全零云水是合法晴空，无含云样本和占用切片', () => {
  const p = profile()
  assert.ok(isValidProfile(p))
  assert.equal(volumeSummary(p),null)
  assert.equal(sampleVolume(p,'all',116.375,40),null)
  const v = volumePixels(p)
  assert.deepEqual(v.slices,[])
  assert.equal(v.bytes.length,2 * 4 * v.depth)
  assert.ok(v.bytes.every(x => x === 0))
})

test('所有样本均低于海平面时使用空纹理，避免分配非法深度', () => {
  const p = profile()
  for (const [k,level] of p.levels.entries()) {
    level.height.fill(-1000 + k * 50)
    level.water.fill(100)
  }
  assert.equal(volumeSummary(p),null)
  const v = volumePixels(p)
  assert.equal(v.depth,1)
  assert.deepEqual(v.slices,[])
  assert.ok(v.bytes.every(x => x === 0))
})

test('批次、格网、等压面、垂直层序和数值异常会被拒绝，不会显示为晴空', async () => {
  const p = profile()
  const invalid = [null,{...p,t:run-1},{...p,run:NaN},{...p,width:1},{...p,height:129},
    {...p,bounds:[116,40,118,38]},{...p,bounds:[116,38,Infinity,40]},{...p,levels:p.levels.slice(1)}]
  for (const bad of [{hpa:975},{height:[0,0,0]},{height:[-1001,0,0,0]},{height:[250,250,250,500]},
    {height:[250,250,250,251.5]},{water:[1,2,3]},{water:[0,null,0,0]},{water:[0,0,-1,0]},
    {water:[0,0,0,50001]},{water:[.5,0,0,0]}]) {
    invalid.push({...p,levels:[{...p.levels[0],...bad},...p.levels.slice(1)]})
  }
  for (const frame of invalid) {
    assert.equal(isValidProfile(frame),false)
    assert.equal(volumeSummary(frame),null)
    assert.equal(volumeColumn(frame,'all'),null)
    assert.equal(sampleVolume(frame,'all',116.375,40),null)
    assert.throws(() => volumePixels(frame),/剖面/)
    await assert.rejects(prepareProfile(frame,{}),/剖面/)
  }
  for (const band of ['total','toString','']) {
    assert.equal(volumeSummary(p,band),null)
    assert.equal(volumeColumn(p,band),null)
    assert.equal(sampleVolume(p,band,116.375,40),null)
    assert.throws(() => volumePixels(p,band),/剖面/)
  }
})

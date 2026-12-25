import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { imageryEvents, imageryTile, retrySatellite } from '../src/clippedTiles.js'
import { grid } from '../src/terrainGrid.js'
import { terrainLight } from '../src/terrainLight.js'
import { tileCoverage } from '../src/tileCoverage.js'

function stubGlobal(t,name,value) {
  const old = Object.getOwnPropertyDescriptor(globalThis,name)
  Object.defineProperty(globalThis,name,{configurable:true,value})
  t.after(() => old ? Object.defineProperty(globalThis,name,old) : delete globalThis[name])
}

async function localReader(t,decode) {
  // 每项测试使用独立缓存。读取项目实际影像包，仅模拟浏览器解码和画布。
  const { imageryTile } = await import('../src/clippedTiles.js?' + t.name)
  t.mock.method(globalThis,'fetch',async url => {
    assert.equal(url,'/terrain/eox-2025.bin')
    return new Response(await readFile(new URL('../public/terrain/eox-2025.bin',import.meta.url)))
  })
  stubGlobal(t,'createImageBitmap',decode)
  stubGlobal(t,'OffscreenCanvas',class {
    draws = []
    getContext() { return this }
    beginPath() {}
    moveTo() {}
    lineTo() {}
    closePath() {}
    clip(rule) { this.rule = rule }
    drawImage(image,...args) {
      assert.equal(image.closed,false)
      this.draws.push({image,args})
    }
    transferToImageBitmap() { return {draws:this.draws,rule:this.rule} }
  })
  return (key,controller=new AbortController()) => imageryTile({url:'jjj://local/'+key},controller)
}

function bitmap() {
  return {width:256,height:256,closed:false,close(){ assert.equal(this.closed,false); this.closed = true }}
}

test('子图复用解码后的母图，独立裁切、传递和释放', async t => {
  let decodes = 0
  const read = await localReader(t,async () => { decodes++; return bitmap() })
  const [edge,inside] = await Promise.all([read('9/418/194'),read('9/419/195')])
  assert.equal(decodes,1)
  assert.notEqual(edge.data,inside.data)
  assert.equal(edge.data.rule,'evenodd')
  assert.equal(inside.data.rule,undefined)
  assert.deepEqual(edge.data.draws[0].args,[0,0,512,512])
  assert.deepEqual(inside.data.draws[0].args,[-256,-256,512,512])
  assert.equal(edge.data.draws[0].image,inside.data.draws[0].image)
  const cached = (await read('9/420/194')).data.draws[0].image
  const direct = (await read('8/210/97')).data
  assert.notEqual(direct,cached)
  direct.close()
  assert.equal((await read('9/421/195')).data.draws[0].image,cached)
  assert.equal(decodes,3)
})

test('共享解码期间取消第一个子图不影响其余读者', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers()
  const source = bitmap(), controller = new AbortController()
  let decodes = 0
  const read = await localReader(t,async () => { decodes++; started.resolve(); return finish.promise })
  const first = read('9/420/194',controller)
  const second = read('9/421/195')
  await started.promise
  controller.abort()
  finish.resolve(source)
  await assert.rejects(first,{name:'AbortError'})
  assert.equal((await second).data.draws[0].image,source)
  assert.equal(decodes,1)
  assert.equal(source.closed,false)
})

test('损坏的母图及时释放，后续读取能够重新解码', async t => {
  const bad = {...bitmap(),width:0}, good = bitmap()
  let decodes = 0
  const read = await localReader(t,async () => ++decodes === 1 ? bad : good)
  await assert.rejects(read('9/420/194'),/尺寸异常/)
  assert.equal(bad.closed,true)
  assert.equal((await read('9/420/194')).data.draws[0].image,good)
  assert.equal(decodes,2)
})

test('母图缓存限制为十二张，淘汰时跳过仍在解码和最近命中的母图', async t => {
  const images = []
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  const read = await localReader(t,async () => {
    const image = bitmap()
    images.push(image)
    if (images.length === 1) { started.resolve(); await resume.promise }
    return image
  })
  const keys = ['417/191','417/195','417/196','417/198','417/200','418/189','418/190',
    '418/192','418/194','418/196','418/198','418/200','420/190']
  const pending = read('9/'+keys[0])
  await started.promise
  for (const key of keys.slice(1,12)) await read('9/'+key)
  await read('9/'+keys[1])
  await read('9/'+keys[12])
  assert.equal(images.length,13)
  assert.equal(images[1].closed,false)
  assert.equal(images[2].closed,true)
  resume.resolve()
  assert.equal((await pending).data.draws[0].image,images[0])
  await read('9/'+keys[2])
  assert.equal(images.length,14)
  assert.equal(images.filter(image => !image.closed).length,12)
})

test('关闭坡面光照后更新时刻和夸张倍率不再使地形缓存失效，重启应用当前光向', () => {
  const light = terrainLight()
  light.update(false,120,20,1)
  assert.equal(light.terrainTileRevision,0)
  light.update(true,120,20,1)
  light.update(false,120,20,1)
  assert.equal(light.terrainTileRevision,2)
  for (let i=0; i<288; i++) light.update(false,i,45-i/2,i%8+1)
  assert.equal(light.terrainTileRevision,2)
  light.update(true,230,35,3)
  light.update(true,230,35,3)
  assert.equal(light.terrainTileRevision,3)
  light.update(true,231,35,3)
  assert.equal(light.terrainTileRevision,4)
})

test('影像和地形按同一省界跳过区外块，跨界块仍保留裁剪几何', async t => {
  const { terrainTile } = await import('../src/terrainGrid.js')
  const requests = t.mock.method(globalThis,'fetch',() => { throw Error('不应请求区外图块') })
  assert.equal(tileCoverage(14,13489,6208)?.full,true)
  assert.ok(tileCoverage(8,209,96)?.features.length)
  for (const key of ['8/212/100','14/13616/6405']) {
    assert.deepEqual(await terrainTile({url:'jjj-dem://'+key},new AbortController()),{data:null})
    assert.deepEqual(await imageryTile({url:'jjj://arcgis/'+key},new AbortController()),{data:null})
    assert.deepEqual(await imageryTile({url:'jjj://local/'+key},new AbortController()),{data:null})
  }
  assert.equal(requests.mock.callCount(),0)
})

test('地形和坡面并发共用一次 Range 请求，单层取消保留另一层，命中缓存仍独立解码', async t => {
  const { terrainTile } = await import('../src/terrainGrid.js?shared')
  const request = {url:'jjj-dem://10/843/388'}
  const start = Promise.withResolvers(), response = Promise.withResolvers()
  const ranges = []
  t.mock.method(globalThis,'fetch',async (url,{signal,headers}) => {
    if (url.endsWith('/index.json')) return Response.json({ tiles:{'10/843/388':[7,3]} })
    ranges.push([url,headers.Range])
    start.resolve(signal)
    return response.promise
  })
  stubGlobal(t,'createImageBitmap',async blob => ({width:256,height:256,value:await blob.text()}))
  const a = new AbortController()
  const first = terrainTile(request,a)
  const second = terrainTile(request,new AbortController())
  const signal = await start.promise
  a.abort()
  await assert.rejects(first,{name:'AbortError'})
  assert.equal(signal.aborted,false)
  response.resolve(new Response('PNG',{status:206,headers:{'Content-Range':'bytes 7-9/100'}}))
  const b = await second, c = await terrainTile(request,new AbortController())
  assert.deepEqual(ranges,[['/terrain/tiles/10.bin','bytes=7-9']])
  assert.equal(b.data.value,'PNG')
  assert.notEqual(c.data,b.data)
})

test('最后一个图层也取消时中断下载，过期请求不进入父图回退', async t => {
  const { terrainTile } = await import('../src/terrainGrid.js?abort')
  const start = Promise.withResolvers()
  const ranges = []
  t.mock.method(globalThis,'fetch',async (url,{signal}) => {
    if (url.endsWith('/index.json')) return Response.json({ tiles:{'10/843/388':[7,3]} })
    ranges.push(url)
    start.resolve(signal)
    return new Promise((_,reject) => signal.addEventListener('abort',() => reject(signal.reason)))
  })
  const a = new AbortController()
  const tile = terrainTile({url:'jjj-dem://10/843/388'},a)
  const signal = await start.promise
  a.abort()
  await assert.rejects(tile,{name:'AbortError'})
  assert.equal(signal.aborted,true)
  assert.deepEqual(ranges,['/terrain/tiles/10.bin'])
})

function stubPixels(t,decode = async image => image,onLine=false) {
  stubGlobal(t,'navigator',{onLine})
  stubGlobal(t,'ImageData',class {
    constructor(width,height) { this.width=width; this.height=height; this.data=new Uint8ClampedArray(width*height*4) }
  })
  stubGlobal(t,'createImageBitmap',decode)
}

function elevation(image,i,j) {
  const k = (j*image.width+i)*4
  return (image.data[k]-128)*256 + image.data[k+1] + image.data[k+2]/256
}

test('离线地形分块字节数正确但解码失败时，当前回退概览，下次读取恢复的分块', async t => {
  const { terrainTile } = await import('../src/terrainGrid.js?repair')
  const values = new Uint16Array(grid.width*grid.height).fill(500)
  let ranges = 0
  t.mock.method(globalThis,'fetch',async url => {
    if (url.endsWith('/index.json')) return Response.json({tiles:{'10/843/388':[7,3]}})
    if (url.endsWith('/jjj-z7.bin')) return new Response(values)
    return new Response(++ranges === 1 ? 'BAD' : 'PNG', {status:206,headers:{'Content-Range':'bytes 7-9/100'}})
  })
  stubPixels(t,async blob => {
    if (!(blob instanceof Blob)) return blob
    if (await blob.text() !== 'PNG') throw Error('损坏的分块')
    return {width:256,height:256,detail:true}
  })
  const read = async () => (await terrainTile({url:'jjj-dem://10/843/388'},new AbortController())).data
  assert.equal(elevation(await read(),0,0),500)
  assert.equal((await read()).detail,true)
  assert.equal((await read()).detail,true)
  assert.equal(ranges,2)
})

test('概览共用一份高程，跨块滤波衔接山脊，原生 z7 高度不受影响', async t => {
  const { terrainTile } = await import('../src/terrainGrid.js?overview')
  const values = new Uint16Array(grid.width*grid.height).fill(500)
  values[(256+40)*grid.width+511] = 900
  const requests = t.mock.method(globalThis,'fetch',async () => new Response(values))
  stubPixels(t)
  const [coarse,left,right,native] = await Promise.all(['5/26/12','6/52/24','6/53/24','7/105/48'].map(
    async key => (await terrainTile({url:'jjj-dem://'+key},new AbortController())).data,
  ))
  assert.deepEqual(requests.mock.calls.map(c => c.arguments[0]),['/terrain/jjj-z7.bin'])
  assert.deepEqual([coarse,left,right,native].map(im => im.width),[512,512,512,256])
  assert.equal(elevation(left,510,40),550)
  assert.equal(elevation(left,511,40),600)
  assert.equal(elevation(right,0,40),550)
  assert.equal(elevation(right,1,40),500)
  assert.equal(elevation(native,255,40),900)
})

function stubSlope(t,onLine=false) {
  const rgba = new Uint8ClampedArray(256*256*4)
  for (let i=0; i<256*256; i++) {
    const h = 224+i%256
    rgba.set([128+(h>>8),h&255,0,255],i*4)
  }
  const close = t.mock.fn()
  stubPixels(t,async blob => blob instanceof Blob ? {width:256,height:256,close} : blob,onLine)
  stubGlobal(t,'OffscreenCanvas',class {
    getContext() {return this}
    drawImage() {}
    getImageData() {return {data:rgba}}
  })
  return close
}

test('本地概览损坏时，在线 DEM 仍与同级邻块等宽并保持格心对齐', async t => {
  const { terrainTile } = await import('../src/terrainGrid.js?remote')
  const close = stubSlope(t,true)
  const requests = t.mock.method(globalThis,'fetch',async url => url.endsWith('.bin')
    ? new Response('invalid')
    : new Response('PNG'))
  const {data} = await terrainTile({url:'jjj-dem://6/52/24'},new AbortController())
  assert.equal(requests.mock.callCount(),2)
  assert.equal(close.mock.callCount(),1)
  assert.equal(data.width,512)
  assert.equal(elevation(data,63,127),255.25)
  assert.equal(elevation(data,64,127),255.75)
})

test('在线地形连续返回 200 坏图也会暂缓请求，八秒后解码正常自动恢复', async t => {
  const { terrainTile } = await import('../src/terrainGrid.js?bad-images')
  const values = new Uint16Array(grid.width*grid.height).fill(750)
  let remote = 0, now = 1000
  t.mock.method(Date,'now',() => now)
  t.mock.method(globalThis,'fetch',async url => {
    if (url.endsWith('/index.json')) return Response.json({tiles:{}})
    if (url.endsWith('/jjj-z7.bin')) return new Response(values)
    return new Response(++remote <= 4 ? 'HTML' : 'PNG')
  })
  stubPixels(t,async blob => {
    if (!(blob instanceof Blob)) return blob
    if (await blob.text() !== 'PNG') throw Error('坏图')
    return {width:256,height:256,detail:true}
  },true)
  const read = async () => (await terrainTile({url:'jjj-dem://10/843/388'},new AbortController())).data
  for (let i=0; i<4; i++) assert.equal(elevation(await read(),0,0),750)
  now += 7999
  const fallback = await read()
  assert.equal(remote,4)
  assert.equal(elevation(fallback,0,0),750)
  now++
  assert.equal((await read()).detail,true)
  assert.equal(remote,5)
})

test('断网时父块只解码一次，跨 255 到 256 米的坡面在相邻子块间连续', async t => {
  const { terrainTile } = await import('../src/terrainGrid.js?parent')
  const close = stubSlope(t)
  t.mock.method(globalThis,'fetch',async url => url.endsWith('/index.json')
    ? Response.json({tiles:{'10/843/388':[7,3]}})
    : new Response('PNG',{status:206,headers:{'Content-Range':'bytes 7-9/100'}}))
  const [left,right] = await Promise.all([13489,13490].map(
    async x => (await terrainTile({url:'jjj-dem://14/'+x+'/6208'},new AbortController())).data,
  ))
  assert.equal(close.mock.callCount(),1)
  assert.notEqual(left,right)
  assert.equal(elevation(left,255,127),255.46875)
  assert.equal(elevation(right,0,127),255.53125)
})

test('断网且父层返回整包时停止读取，按 z14 格心位置在 z7 高程上双线性插值', async t => {
  const { terrainTile } = await import('../src/terrainGrid.js?offline')
  const values = new Uint16Array(grid.width*grid.height)
  const x = 13489*2-grid.x*256, y = 6208*2-grid.y*256
  for (let dy=-1; dy<=2; dy++) {
    for (let dx=-1; dx<=2; dx++) values[(y+dy)*grid.width+x+dx] = 903+80*dx+128*dy
  }
  const requests = []
  let cancelled = false
  t.mock.method(globalThis,'fetch',async url => {
    requests.push(url)
    if (url.endsWith('/index.json')) return Response.json({tiles:{'10/843/388':[7,3]}})
    if (url.endsWith('/10.bin')) return new Response(new ReadableStream({ cancel() { cancelled = true } }))
    return new Response(values)
  })
  stubPixels(t)
  const { data } = await terrainTile({url:'jjj-dem://14/13489/6208'},new AbortController())
  assert.deepEqual(requests,['/terrain/tiles/index.json','/terrain/tiles/10.bin','/terrain/jjj-z7.bin'])
  assert.equal(cancelled,true)
  const h = (i,j) => elevation(data,i,j)
  assert.equal(h(0,0),799.8125)
  assert.equal(h(127,127),1006.1875)
  assert.equal(h(128,128),1007.8125)
  assert.equal(h(255,255),1214.1875)
  assert.equal(h(128,127)-h(127,127),0.625)
  assert.equal(h(127,128)-h(127,127),1)
})

test('双影像源都返回 HTTP 200 坏图时保留底图，重试仅在解码成功后报告恢复', async t => {
  const calls = [], events = []
  const report = e => events.push(e.detail.ok)
  imageryEvents.addEventListener('tile',report)
  t.after(() => { imageryEvents.removeEventListener('tile',report); retrySatellite() })
  let healthy = false
  t.mock.method(globalThis,'fetch',async url => {
    calls.push(url)
    return new Response(healthy ? 'PNG' : 'HTML')
  })
  stubGlobal(t,'createImageBitmap',async blob => {
    if (await blob.text() !== 'PNG') throw Error('坏图')
    return {width:256,height:256}
  })
  const request = {url:'jjj://arcgis/10/843/388'}
  assert.deepEqual(await imageryTile(request,new AbortController()),{data:null})
  healthy = true
  retrySatellite()
  assert.equal((await imageryTile(request,new AbortController())).data.width,256)
  assert.deepEqual(events,[false,true])
  assert.equal(calls.length,3)
  assert.ok(calls[1].includes('/s2cloudless-2025_3857/'))
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { imageryEvents, imageryTile, retrySatellite } from '../src/clippedTiles.js'
import { grid } from '../src/terrainGrid.js'
import { tileCoverage } from '../src/tileCoverage.js'

function stubGlobal(t,name,value) {
  const old = Object.getOwnPropertyDescriptor(globalThis,name)
  Object.defineProperty(globalThis,name,{configurable:true,value})
  t.after(() => old ? Object.defineProperty(globalThis,name,old) : delete globalThis[name])
}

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

test('断网且父层返回整包时停止读取，按 z14 瓦片位置取 z7 对应网格', async t => {
  const { terrainTile } = await import('../src/terrainGrid.js?offline')
  const values = new Uint16Array(grid.width*grid.height)
  const x = 13489*2-grid.x*256, y = 6208*2-grid.y*256
  values[y*grid.width+x] = 903
  values[(y+1)*grid.width+x+1] = 1111
  const requests = []
  let cancelled = false
  t.mock.method(globalThis,'fetch',async url => {
    requests.push(url)
    if (url.endsWith('/index.json')) return Response.json({tiles:{'10/843/388':[7,3]}})
    if (url.endsWith('/10.bin')) return new Response(new ReadableStream({ cancel() { cancelled = true } }))
    return new Response(values)
  })
  stubGlobal(t,'navigator',{onLine:false})
  stubGlobal(t,'ImageData',class {
    constructor(width,height) { this.width=width; this.height=height; this.data=new Uint8Array(width*height*4) }
  })
  stubGlobal(t,'createImageBitmap',async image => image)
  const { data } = await terrainTile({url:'jjj-dem://14/13489/6208'},new AbortController())
  assert.deepEqual(requests,['/terrain/tiles/index.json','/terrain/tiles/10.bin','/terrain/jjj-z7.bin'])
  assert.equal(cancelled,true)
  const h = (i,j) => (data.data[(j*256+i)*4]-128)*256+data.data[(j*256+i)*4+1]
  assert.equal(h(0,0),903)
  assert.equal(h(127,127),903)
  assert.equal(h(128,128),1111)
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
})

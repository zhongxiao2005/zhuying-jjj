import { publishedMedia } from '../preview/publishedMedia.js'
import { unique } from './nearby.js'

export function describe(spots, offline=false) {
  const region = new Map(), themes = new Map(), levels = Array(9).fill(0)
  const elevations = []
  const count = (map,k) => map.set(k,(map.get(k) || 0)+1)
  const media = {photo:0, panorama:0, online_panorama:offline ? null : 0, covered_unique:0}
  const records = unique(spots).map(spot => {
    const {id,name,region:area,lng,lat,elevation,bortle} = spot
    const tags = [...new Set(spot.themes || [])]
    count(region,area)
    for (const tag of tags) count(themes,tag)
    if (Number.isInteger(bortle) && bortle>=1 && bortle<=9) levels[bortle-1]++
    const height = Number.isFinite(elevation) ? elevation : null
    if (height!=null) elevations.push(height)
    const flags = publishedMedia(spot)
    if (offline) flags.has_online_panorama = null
    if (flags.has_photo) media.photo++
    if (flags.has_panorama) media.panorama++
    if (flags.has_online_panorama) media.online_panorama++
    if (Object.values(flags).some(Boolean)) media.covered_unique++
    return {id,name,region:area,lng,lat,elevation:height,bortle,themes:tags,...flags}
  })
  const n = elevations.length
  const elevation = {
    min:n ? Math.min(...elevations) : null, max:n ? Math.max(...elevations) : null,
    mean:n ? elevations.reduce((sum,v)=>sum+v,0)/n : null, missing:records.length-n,
  }
  return {records,region:Object.fromEntries(region),themes:Object.fromEntries(themes),levels,elevation,media}
}

const columns = ['id','name','region','lng','lat','elevation','bortle','themes',
  'has_photo','has_panorama','has_online_panorama']

function cell(value) {
  if (value==null) return ''
  if (Array.isArray(value)) value = value.join('、')
  if (typeof value !== 'string') return String(value)
  // 整列加引号防止换行或分隔符拆列。公式前缀单独转义，保留负数类型。
  if (/^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u.test(value)) value = "'" + value
  return '"' + value.replaceAll('"','""') + '"'
}

export function csv(records) {
  return '\ufeff'+[columns.join(','),...records.map(row=>columns.map(k=>cell(row[k])).join(','))].join('\r\n')+'\r\n'
}

export function geojson(records) {
  return {
    type:'FeatureCollection',
    features:records.map(row=>({
      type:'Feature', geometry:{type:'Point',coordinates:[row.lng,row.lat]},
      properties:Object.fromEntries(columns.map(k=>[k,row[k]])),
    })),
  }
}

export function download(records,format) {
  if (!records.length) return
  const text = format==='csv' ? csv(records) : JSON.stringify(geojson(records),null,2)
  const type = format==='csv' ? 'text/csv;charset=utf-8' : 'application/geo+json'
  const anchor = document.createElement('a')
  anchor.href = URL.createObjectURL(new Blob([text],{type}))
  anchor.download = 'zhuying-spots.' + format
  anchor.click()
  setTimeout(()=>URL.revokeObjectURL(anchor.href),30000)
}

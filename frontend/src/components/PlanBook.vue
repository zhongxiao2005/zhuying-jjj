<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { X, Star, CalendarDays } from '@lucide/vue'
import PlanCard from './PlanCard.vue'
import { beijing } from '../time.js'
import { libraryKey, planSnapshot, readBook, resolvePlan, resolveStation, stationRef } from '../planBook.js'

const props = defineProps({ draft:Object, spots:Array, forecast:Object })
const emit = defineEmits(['restore','visit','close'])
const dialog = ref(null)
const format = ms => beijing(ms).slice(0,16).replace('T',' ')
const title = ref(props.draft ? props.draft.spot.name.slice(0,22) + ' ' + format(props.draft.ms) : '')
const book = ref({plans:[],favorites:[]})
const error = ref('')
const status = ref('')
const deleting = ref('')
let snapshot

function load() {
  try {
    snapshot = localStorage.getItem(libraryKey)
    book.value = readBook(snapshot)
    error.value = ''
    deleting.value = ''
  } catch {
    error.value = '无法读取本机计划。请检查浏览器存储设置，原记录已保留。'
  }
}
function change(update) {
  status.value = ''
  try {
    if (localStorage.getItem(libraryKey) !== snapshot) {
      load()
      status.value = '另一页面更新了计划，请核对后重试。'
      return
    }
    const next = readBook(snapshot)
    const message = update(next)
    const raw = JSON.stringify(next)
    localStorage.setItem(libraryKey,raw)
    snapshot = raw
    book.value = next
    deleting.value = ''
    status.value = message
  } catch (e) {
    status.value = e instanceof DOMException ? '未保存，请检查浏览器是否允许存储或空间是否足够。' : e.message
  }
}
function save() {
  change(next => {
    const item = planSnapshot({...props.draft,title:title.value})
    if (next.plans.some(p => p.title === item.title)) throw Error('同名计划已存在，请换个名称。')
    next.plans.unshift(item)
    return '已保存「'+item.title+'」'
  })
}
function remove(name) {
  change(next => {
    next.plans = next.plans.filter(p => p.title !== name)
    return '已删除计划'
  })
}
function favorite(spot) {
  change(next => {
    const index = next.favorites.findIndex(p => p.id === spot.id)
    if (index >= 0) {
      next.favorites.splice(index,1)
      return '已取消收藏'
    }
    next.favorites.unshift(stationRef(spot))
    return '已收藏机位'
  })
}
function open(item, plan) {
  const result = plan ? resolvePlan(item,props.spots) : resolveStation(item,props.spots)
  if (result.error) status.value = result.error
  else if (plan) emit('restore',result)
  else emit('visit',result.spot)
}
function sync(event) {
  if (event.key === libraryKey || event.key === null) load()
}
onMounted(() => {
  load()
  dialog.value.showModal()
  window.addEventListener('storage',sync)
})
onBeforeUnmount(() => window.removeEventListener('storage',sync))
</script>

<template>
  <dialog ref="dialog" aria-label="我的拍摄计划" class="glass library" @cancel.prevent="emit('close')" @keydown.esc.stop>
    <div class="row"><h2>拍摄计划与收藏</h2><button aria-label="关闭计划" @click="emit('close')"><X /></button></div>
    <p v-if="error" role="alert">{{ error }}</p>
    <PlanCard v-if="draft" :draft="draft" :forecast="forecast" />
    <template v-if="!error">
      <form v-if="draft" @submit.prevent="save">
        <div class="row"><strong>{{ draft.spot.name }}</strong>
          <button type="button" @click="favorite(draft.spot)"><Star />{{ book.favorites.some(s => s.id === draft.spot.id) ? '取消收藏' : '收藏机位' }}</button>
        </div>
        <p>{{ format(draft.ms) }} · 北京时间 · {{ draft.is3D ? '三维' : '二维' }} · {{ draft.theme || '默认题材' }}
          <template v-if="draft.target"> · 含目标</template><template v-if="draft.lens"> · {{ draft.lens.focal }} mm</template> · 对比 {{ draft.compared.length }} 处</p>
        <div class="row"><input v-model="title" maxlength="40" required aria-label="计划名称">
          <button class="btn primary" :disabled="!title.trim()">保存计划</button></div>
      </form>
      <p v-else>选择已入库的机位后，可在此保存计划或收藏机位。</p>
      <p>仅存于本机当前浏览器，包含站位和所选目标坐标。恢复时重查机位和预报，不保存照片、天气或单次联网授权。</p>
      <p role="status" class="status" v-if="status">{{ status }}</p>
      <h3><CalendarDays /> 我的计划 · {{ book.plans.length }}</h3>
      <article v-for="item in book.plans" :key="item.title">
        <div><strong>{{ item.title }}</strong><p>{{ item.spot.name }} · {{ format(item.ms) }} · {{ item.theme || '默认题材' }}<template v-if="item.lens"> · {{ item.lens.focal }} mm</template></p></div>
        <div class="row" v-if="deleting === item.title">
          <button @click="remove(item.title)">确认删除</button><button @click="deleting=''">取消</button>
        </div>
        <div class="row" v-else>
          <button @click="open(item,true)">恢复</button><button @click="deleting=item.title">删除</button>
        </div>
      </article>
      <h3><Star /> 收藏机位 · {{ book.favorites.length }}</h3>
      <article v-for="place in book.favorites" :key="place.id">
        <button @click="open(place,false)">{{ place.name }}</button><button @click="favorite(place)">移除收藏</button>
      </article>
    </template>
  </dialog>
</template>

<style scoped>
.library { color:inherit; width:min(500px,94vw); max-height:85dvh; margin:auto; padding:20px; background:#0c1725 }
.library::backdrop { background:#01081099 }
h2 { font-size:18px; margin:0 }
h3 { font-size:14px; margin:16px 0 6px }
button,h3 { display:flex; align-items:center; gap:6px; flex:none }
button { padding:5px 0; color:var(--blue) }
p { font-size:12px; color:var(--muted); margin:6px 0; overflow-wrap:anywhere }
.status { color:var(--gold) }
form,article { padding:10px 0; border-bottom:1px solid var(--line) }
article { display:flex; justify-content:space-between; gap:6px; align-items:center; flex-wrap:wrap }
strong { overflow-wrap:anywhere }
article .row { margin-left:auto }
</style>

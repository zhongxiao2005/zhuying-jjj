<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import { MapPin, Trash2, X } from '@lucide/vue'
import { spots as builtins } from '../demo.js'
import { useGround } from '../ground.js'

const props = defineProps({ spot: Object, editing: Boolean, saving: Boolean, error: String })
const emit = defineEmits(['close', 'save', 'remove'])
const picking = defineModel('picking')
const confirming = ref(false)
const cancelButton = ref(null)
const deleteButton = ref(null)
const pickButton = ref(null)
const editable = computed(() => props.editing && props.spot?.is_custom === true && !props.spot.temporary)
const original = editable.value ? props.spot : null
const position = original ?? (props.spot?.temporary ? props.spot : null)
// 单独复制题材，关闭表单或保存失败都不会改动地图上的原对象。
const draft = ref({
  name: original?.name ?? '', lng: position?.lng ?? '', lat: position?.lat ?? '',
  elevation: '', bortle: original?.bortle ?? original?.bortle_level ?? 5,
  themes: [...(original?.themes ?? ['日出'])], difficulty: original?.difficulty ?? '中等',
  description: original?.description ?? '', target_peak_id: original?.target_peak_id ?? null,
})
const themes = [...new Set([...builtins.flatMap(spot => spot.themes), ...draft.value.themes])]
const { region, mode, status, estimate, ready, moved, manual, accept, retry } = useGround(draft, original)
const canSave = computed(() => !props.saving && (!props.editing || editable.value) &&
  draft.value.name.trim() && ready.value && draft.value.themes.length > 0)
function applyPosition({ lng, lat }) {
  Object.assign(draft.value, { lng, lat })
  picking.value = false
}
watch(picking, active => { if (!active) pickButton.value?.focus() }, { flush: 'post' })
function toggleTheme(theme) {
  const selected = draft.value.themes
  const index = selected.indexOf(theme)
  if (index >= 0) selected.splice(index, 1)
  else selected.push(theme)
}
function save() {
  if (!canSave.value || confirming.value) return
  const { name, themes, description, ...fields } = draft.value
  emit('save', { ...fields, region: region.value, name: name.trim(), themes: [...themes], description: description.trim() })
}
function confirmRemoval(active) {
  if (props.saving || !editable.value) return
  confirming.value = active
  nextTick(() => (active ? cancelButton : deleteButton).value?.focus())
}
function close() {
  if (props.saving) return
  if (confirming.value) confirmRemoval(false)
  else emit('close')
}
function remove() {
  if (props.saving || !editable.value || !confirming.value) return
  emit('remove')
}
// 请求结束后若仍在编辑，说明删除失败，保留草稿以便核对。
watch(() => props.saving, active => { if (!active) confirming.value = false })
defineExpose({ applyPosition })
</script>

<template>
  <div v-if="picking" class="glass pick-hint">
    点击地图选取经纬度与高程
    <button class="btn" @click="picking = false">取消取点</button>
  </div>
  <div v-else class="backdrop" @click.self="close" @keydown.esc.stop.prevent="close">
    <section v-if="confirming && editable" class="glass add-spot" role="alertdialog"
      aria-label="确认删除机位" aria-modal="true" aria-describedby="delete-message">
      <h2>删除机位？</h2>
      <p id="delete-message">将从本地机位库永久删除「{{ spot.name }}」，此操作无法撤销。</p>
      <div class="row">
        <button ref="cancelButton" class="btn" :disabled="saving" @click="confirmRemoval(false)">取消</button>
        <button class="btn danger" :disabled="saving" @click="remove">{{ saving ? '删除中…' : '确认删除' }}</button>
      </div>
    </section>
    <form v-else class="glass add-spot" role="dialog" :aria-label="editing ? '编辑机位' : '添加机位'"
      aria-modal="true" @submit.prevent="save">
      <div class="row">
        <h2>{{ editing ? '编辑机位' : '添加机位' }}</h2>
        <button type="button" :aria-label="editing ? '关闭编辑' : '关闭添加'" :disabled="saving" @click="close"><X /></button>
      </div>
      <p>保存到本地机位库。按坐标估算地面海拔，可手填实际机位海拔。</p>
      <fieldset :disabled="saving">
        <label>机位名称<input autofocus required maxlength="100" v-model.trim="draft.name" placeholder="输入机位名称"></label>
        <div class="fields">
          <label>地区<input readonly :value="region || ''" placeholder="按坐标识别"></label>
          <label>抵达难度<select v-model="draft.difficulty">
            <option v-for="level in ['轻松','中等','硬核']" :key="level">{{ level }}</option>
          </select></label>
          <label>经度 °E<input type="number" step="any" min="113" max="120" required v-model.number="draft.lng"></label>
          <label>纬度 °N<input type="number" step="any" min="36" max="43" required v-model.number="draft.lat"></label>
          <label>海拔（米）<input type="number" step="any" min="-500" max="9000" required
            v-model.number="draft.elevation" @input="manual" aria-describedby="ground-info"
            :placeholder="status === 'loading' ? '查询中…' : '可手填'"></label>
          <label>暗夜等级<input type="number" min="1" max="9" required v-model.number="draft.bortle"></label>
        </div>
        <p id="ground-info" role="status" v-if="region">
          <span v-if="mode === 'stored'">保留原档案海拔。</span>
          <span v-else-if="mode === 'manual'">{{ moved ? '坐标已变，请核对手填海拔。' : '使用手填海拔。' }}</span>
          <template v-if="status === 'loading'">正在查询本机地面高程…</template>
          <template v-else-if="estimate">
            地面估高 {{ estimate.elevation }} 米 · {{ estimate.source }}
            <span v-if="estimate.resolution"> · 网格约 {{ Math.round(estimate.resolution) }} 米</span>
            <button v-if="mode !== 'auto'" type="button" @click="accept">采用估高</button>
          </template>
          <template v-else>
            {{ status === 'missing' ? '该处暂无地面高程。' : '本机高程查询失败。' }}
            <span v-if="!ready">请手填海拔或</span><button type="button" @click="retry">重试查询</button>
          </template>
        </p>
        <div class="row">
          <span>拍摄题材 · 可多选</span>
          <button ref="pickButton" class="btn pick" type="button" @click="picking = true"><MapPin />地图取点</button>
        </div>
        <div class="choices" role="group" aria-label="拍摄题材">
          <button v-for="theme in themes" :key="theme" type="button"
            :aria-pressed="draft.themes.includes(theme)" @click="toggleTheme(theme)">{{ theme }}</button>
        </div>
        <label v-if="original?.target_peak_id" class="extra">关联目标
          <select v-model="draft.target_peak_id">
            <option :value="original.target_peak_id">{{ original.target ?? original.target_peak?.name ?? original.target_peak_id }}</option>
            <option :value="null">取消关联</option>
          </select>
        </label>
        <label class="extra">机位简介
          <textarea v-model="draft.description" rows="2" maxlength="2000" placeholder="可选，记录路线、取景方向等"></textarea>
        </label>
      </fieldset>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="region === null" role="alert">坐标在京津冀范围外，请修改经纬度或重新取点。</p>
      <p v-else-if="!draft.themes.length" role="alert">请至少选择一个拍摄题材。</p>
      <div class="row actions-row">
        <button v-if="editable" ref="deleteButton" type="button" class="btn danger" :disabled="saving"
          @click="confirmRemoval(true)"><Trash2 />删除机位</button>
        <button v-else type="button" class="btn" :disabled="saving" @click="close">取消</button>
        <button class="btn primary" :disabled="!canSave">{{ saving ? '保存中…' : editing ? '保存修改' : '添加到地图' }}</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
fieldset { border:0; margin:0; padding:0; min-width:0; font-size:13px }
.fields { gap:10px 14px; margin:10px 0 }
.fields label { min-width:0 }
.pick { padding:6px 9px; color:var(--gold) }
.extra,.actions-row { margin-top:12px }
textarea { display:block; width:100%; margin-top:5px; padding:8px; border-radius:8px;
  border:1px solid var(--line); font:inherit; color:inherit; background:#182431; resize:vertical }
.add-spot p { overflow-wrap:anywhere }
#ground-info button { color:var(--blue); padding:2px 4px; text-decoration:underline }
.danger,.add-spot p[role=alert] { color:#ffab9e }
.danger { border-color:#ffab9e66 }
.danger:not(:disabled):hover { color:#ffd0c8; background:#ffab9e14 }
</style>

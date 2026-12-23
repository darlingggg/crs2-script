<script setup lang="ts">
import { ref } from 'vue'
import { ArrowRight, LoaderCircle } from 'lucide-vue-next'
import type { TaskChoice } from '../server/release-prompts'

const props = defineProps<{ deploymentId: string; choice: TaskChoice }>()
const emit = defineEmits<{ refresh: [id: string] }>()
const selected = ref('')
const sending = ref(false)
const error = ref('')

async function submit() {
  if (!selected.value || sending.value) return
  sending.value = true
  error.value = ''
  try {
    const response = await fetch(`/api/deployments/${props.deploymentId}/task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ choiceId: props.choice.id, task: selected.value }),
    })
    if (!response.ok) throw new Error((await response.json()).error || '提交失败，请重试')
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '提交失败，请重试'
    sending.value = false
  }
  emit('refresh', props.deploymentId)
}
</script>

<template>
  <form class="task-picker" @submit.prevent="submit">
    <div class="task-heading">
      <strong>选择发布任务</strong>
      <span>仅用于本次{{ choice.environment }}发布及重试</span>
    </div>
    <div class="task-controls">
      <div class="task-options" role="radiogroup" aria-label="可用的发布任务">
        <label v-for="task in choice.options" :key="task" :class="{ selected: selected === task }">
          <input v-model="selected" type="radio" name="release-task" :value="task" :disabled="sending" />
          {{ task }}
        </label>
      </div>
      <button type="submit" :disabled="!selected || sending">
        {{ sending ? '正在提交' : '确认并继续发布' }}
        <LoaderCircle v-if="sending" class="spinning" :size="15" />
        <ArrowRight v-else :size="15" />
      </button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
  </form>
</template>

<style scoped>
.task-picker { flex: none; padding: 14px 16px 16px; border-top: 1px solid #526259; background: #24312a; color: #f4f7f4; }
.task-heading, .task-controls, .task-options, label, button { display: flex; align-items: center; gap: 8px; }
.task-heading { flex-wrap: wrap; margin-bottom: 12px; font-size: 13px; }
.task-heading span { color: #bacabe; font-size: 11px; }
.task-controls { justify-content: space-between; align-items: flex-end; }
.task-options { flex-wrap: wrap; max-height: 126px; overflow: auto; }
label, button { min-height: 36px; padding: 7px 12px; border-radius: 4px; cursor: pointer; }
label { border: 1px solid #607167; font: 500 13px 'DM Mono', Consolas, monospace; overflow-wrap: anywhere; }
label:hover, label:focus-within { border-color: #d4e1d9; }
label.selected { border-color: #91d7b2; background: #294b39; color: #bff6d5; }
input { margin: 0; accent-color: #86dfae; }
button { flex-shrink: 0; border: 0; background: #a2ebc3; color: #142e22; font-size: 12px; font-weight: 600; }
button:disabled { background: #3c4b42; color: #adbbb1; cursor: default; }
button:enabled:hover { background: #c3f4d9; }
p { margin: 8px 0 0; color: #ffb18e; font-size: 12px; }
@media (max-width: 640px) {
  .task-controls { flex-direction: column; align-items: stretch; }
  button { justify-content: center; }
}
</style>

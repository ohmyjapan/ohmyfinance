<template>
  <details v-if="status?.available || status?.enabled || failed" id="collection-slack-settings" class="mt-4 border-t border-gray-200 pt-3 text-sm dark:border-white/10" @toggle="onToggle">
    <summary class="cursor-pointer rounded py-1 font-medium">{{ t('healthSlack.title') }}
      <span class="ml-2 text-xs font-normal" role="status">{{ stateLabel }}</span>
    </summary>
    <div class="mt-2 max-w-xl space-y-3">
      <p v-if="failed" role="alert">{{ t('healthSlack.failed') }}</p>
      <p v-if="status?.enabled">{{ t('healthSlack.destination',{user:status.recipient}) }}</p>
      <p v-if="status?.enabled && status.lastSent">{{ t('healthSlack.last',{time:format(status.lastSent)}) }}</p>
      <p v-if="status?.enabled && status.lastSweep">{{ t('healthSlack.checked',{time:format(status.lastSweep)}) }}</p>
      <p v-if="late" role="status">{{ t('healthSlack.late') }}</p>
      <p v-if="status?.issue || status?.enabled && !status?.available" role="status">{{ t('healthSlack.'+(status?.issue || 'reconnect')) }}</p>
      <details v-if="status?.history.length">
        <summary class="cursor-pointer py-1">{{ t('healthSlack.history') }}</summary>
        <ul class="mt-1 divide-y divide-gray-200 dark:divide-white/10">
          <li v-for="n in status.history" :key="n.id" class="py-2">
            <a :href="'#collection-'+n.kind+'-'+n.account" class="underline">{{ accounts.find(a=>a.kind===n.kind && a.id===n.account)?.name || t('collectionHealth.'+n.kind) }}</a>
            · {{ t('healthSlack.events.'+n.event) }} · {{ t('healthSlack.delivery.'+n.status) }}
            <span class="block text-xs">{{ format(n.at) }}<template v-if="n.ackAt"> · {{ t('healthSlack.ackAt',{time:format(n.ackAt)}) }}</template></span>
          </li>
        </ul>
      </details>
      <p v-if="status?.pendingUser">{{ t('healthSlack.confirmWho',{user:status.pendingUser,team:status.team}) }}</p>
      <template v-else-if="code && status?.pending">
        <p>{{ t('healthSlack.send') }}</p>
        <code class="block select-all break-all rounded bg-gray-100 p-2 text-sm dark:bg-black/20">{{ code }}</code>
        <a :href="link" target="_blank" rel="noopener noreferrer" class="inline-block underline">{{ t('healthSlack.open') }}</a>
      </template>
      <template v-if="status?.pendingUser">
        <p>{{ t('healthSlack.scope') }}</p>
        <label class="flex items-center gap-2"><input v-model="names" type="checkbox">{{ t('healthSlack.names') }}</label>
        <button type="button" :disabled="busy" @click="action('confirm')">{{ t('healthSlack.enable') }}</button>
      </template>
      <div class="flex flex-wrap gap-2">
        <button v-if="status?.available && !status.pendingUser && (!code || !status.pending)" type="button" :disabled="busy" @click="action('start')">{{ t(status.enabled ? 'healthSlack.change' : 'healthSlack.pair') }}</button>
        <button v-if="status?.enabled" type="button" :disabled="busy" @click="action('disable')">{{ t('healthSlack.disable') }}</button>
        <button type="button" :disabled="busy" @click="read">{{ t('collectionHealth.refresh') }}</button>
      </div>
    </div>
  </details>
</template>
<script setup lang="ts">
import { useUserStore } from '~/stores/user'
import type { subscriptionStatus } from '~/server/services/healthSlackSubscription'
type Status = Awaited<ReturnType<typeof subscriptionStatus>>
const { t, locale } = useI18n()
const user = useUserStore()
defineProps<{accounts:{id:string;kind:string;name:string}[]}>()
const status = ref<Status | null>(null), busy = ref(false), failed = ref(false)
const code = ref(''), link = ref(''), names = ref(false)
const stateLabel = computed(() => status.value?.enabled ? t(status.value.issue || !status.value.available ? 'healthSlack.attention' : status.value.queued ? 'healthSlack.queued' : 'healthSlack.on') : t('healthSlack.off'))
const format = (s: string | number | Date) => new Date(s).toLocaleString(locale.value,{timeZone:'Asia/Tokyo'})+' JST'
const late = computed(()=>{
  const at = status.value?.lastSweep || status.value?.since
  return status.value?.enabled && at && Date.now()-new Date(at).getTime()>15*60_000
})
let timer:ReturnType<typeof setInterval> | undefined
async function request(task?:string) {
  if (busy.value || !user.token) return
  const token = user.token
  busy.value = true
  try {
    const result = await $fetch<Status & {code?:string;link?:string}>('/api/finance-health-slack',{headers:user.authHeader,
      ...(task ? {method:'POST' as const,body:{action:task,shareNames:names.value}} : {})})
    if (token !== user.token) return
    status.value = result
    if (task || !result.pending) { code.value = result.code || ''; link.value = result.link || '' }
    failed.value = false
  } catch { if (token === user.token) failed.value = true }
  finally { busy.value = false }
}
const read = () => request()
const action = (task:string) => request(task)
function onToggle(e:Event) {
  clearInterval(timer)
  if ((e.target as HTMLDetailsElement).open) {
    void read()
    timer = setInterval(() => { if (!document.hidden) void read() },10000)
  }
}
onMounted(read)
onBeforeUnmount(() => clearInterval(timer))
</script>
<style scoped>
button { border:1px solid currentColor; border-radius:.5rem; padding:.35rem .7rem }
button:disabled { opacity:.5 }
</style>

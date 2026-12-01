<template>
  <details ref="panel" id="collection-slack-settings" class="mt-4 border-t border-gray-200 pt-3 text-sm dark:border-white/10" @toggle="onToggle">
    <summary class="cursor-pointer rounded py-1 font-medium">{{ t('healthSlack.title') }}
      <span class="ml-2 text-xs font-normal" role="status">{{ stateLabel }}</span>
    </summary>
    <div class="mt-2 max-w-xl space-y-3">
      <p v-if="failed" role="alert">{{ t(failed) }}</p>
      <p v-if="status && !status.ready && !status.enabled && failed !== 'healthSlack.operatorSetup'" role="status">{{ t('healthSlack.preparing') }}</p>
      <p v-if="status?.enabled && status.channel">
        {{ t('healthSlack.destination') }}
        <a :href="channelLink(status.channel)" target="_blank" rel="noopener noreferrer" class="underline">{{ displayChannel(status.channel,status.channelName) }}</a>
      </p>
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
      <p v-if="status?.pendingUser && status.pendingChannel">{{ t('healthSlack.confirmWho',{user:status.pendingUser}) }}
        <a :href="channelLink(status.pendingChannel,status.pendingTeam)" target="_blank" rel="noopener noreferrer" class="underline">{{ displayChannel(status.pendingChannel,status.pendingChannelName) }}</a>
      </p>
      <template v-if="status?.pendingUser">
        <p>{{ t('healthSlack.scope') }}</p>
        <label class="flex items-center gap-2"><input v-model="names" type="checkbox">{{ t('healthSlack.names') }}</label>
        <button type="button" :disabled="busy" @click="action('confirm')">{{ t('healthSlack.enable') }}</button>
      </template>
      <div class="flex flex-wrap gap-2 pr-24 sm:pr-0">
        <button v-if="status?.ready" type="button" :disabled="busy" @click="action('start')">{{ t(status.enabled || status.pendingUser ? 'healthSlack.change' : 'healthSlack.pair') }}</button>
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
const panel = ref<HTMLDetailsElement | null>(null)
defineProps<{accounts:{id:string;kind:string;name:string}[]}>()
const status = ref<Status | null>(null), busy = ref(false), failed = ref('')
const names = ref(false)
const channelLink = (id:string,team=status.value?.team) => 'https://slack.com/app_redirect?team='+encodeURIComponent(team || '')+'&channel='+encodeURIComponent(id)
const displayChannel = (id:string,name?:string) => name ? '#'+name : id
const stateLabel = computed(() => status.value?.enabled ? t(status.value.issue || !status.value.available ? 'healthSlack.attention' : status.value.queued ? 'healthSlack.queued' : 'healthSlack.on') : t(status.value?.ready ? 'healthSlack.off' : 'healthSlack.preparingShort'))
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
    const result = await $fetch<Status & {url?:string;canonicalUrl?:string}>('/api/finance-health-slack',{headers:user.authHeader,
      ...(task ? {method:'POST' as const,body:{action:task,shareNames:names.value,channel:status.value?.pendingChannel,user:status.value?.pendingUser}} : {})})
    if (token !== user.token) return
    if (task === 'start' && result.canonicalUrl) {
      const canonical = new URL(result.canonicalUrl)
      if (canonical.protocol !== 'https:' || canonical.username || canonical.password || canonical.pathname !== '/' || canonical.hash !== '#collection-slack-settings')
        throw Error('Invalid OMF origin')
      window.location.assign(canonical.toString())
      return
    }
    if (task === 'start' && result.url) {
      const authorization = new URL(result.url)
      if (authorization.origin !== 'https://slack.com' || authorization.pathname !== '/oauth/v2/authorize') throw Error('Invalid Slack authorization URL')
      window.location.assign(authorization.toString())
      return
    }
    status.value = result
    if (task === 'start') names.value = false
    if (task || !['healthSlack.channelAccess','healthSlack.authorizationFailed','healthSlack.authorizationDenied','healthSlack.authorizationCancelled','healthSlack.operatorSetup','healthSlack.chooseChannel'].includes(failed.value)) failed.value = ''
  } catch (err:any) { if (token === user.token) failed.value = err?.response?.status === 422 ? 'healthSlack.channelAccess' : 'healthSlack.failed' }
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
onMounted(() => {
  void read()
  if (window.location.hash === '#collection-slack-settings' || new URLSearchParams(window.location.search).has('slack')) {
    if (panel.value) panel.value.open = true
  }
  const result = new URLSearchParams(window.location.search).get('slack')
  if (result === 'failed') failed.value = 'healthSlack.authorizationFailed'
  if (result === 'cancelled') failed.value = 'healthSlack.authorizationCancelled'
  if (result === 'denied') failed.value = 'healthSlack.authorizationDenied'
  if (result === 'operator') failed.value = 'healthSlack.operatorSetup'
  if (result === 'channel') failed.value = 'healthSlack.chooseChannel'
})
onBeforeUnmount(() => clearInterval(timer))
</script>
<style scoped>
button { border:1px solid currentColor; border-radius:.5rem; padding:.35rem .7rem }
button:disabled { opacity:.5 }
</style>

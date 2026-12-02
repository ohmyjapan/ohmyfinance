<template>
  <section class="rounded-2xl border border-gray-200 bg-white p-4 text-gray-800 dark:border-white/10 dark:bg-white/5 dark:text-gray-100 sm:p-6" aria-labelledby="collection-health-title">
    <header class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 id="collection-health-title" class="text-lg font-semibold">{{ t('collectionHealth.title') }}</h2>
        <p v-if="report?.accounts.length" class="mt-1 text-sm text-gray-600 dark:text-gray-300">{{ overview }}</p>
      </div>
      <button type="button" class="refresh inline-flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium dark:border-white/20" :disabled="busy" @click="refresh">
        <RefreshCw :size="14" aria-hidden="true" />{{ t('collectionHealth.refresh') }}
      </button>
    </header>
    <p v-if="error" role="alert" class="mt-3 text-sm text-red-700 dark:text-red-300">{{ t(report ? 'collectionHealth.staleReport' : 'collectionHealth.error') }}</p>
    <p v-if="!report && !error" role="status" class="mt-3 text-sm">{{ t('collectionHealth.loading') }}</p>
    <p v-if="report && !report.accounts.length" class="mt-3 text-sm">{{ t('collectionHealth.empty') }}</p>
    <template v-if="report?.accounts.length">
      <div class="columns column-labels mt-4 rounded-lg bg-gray-50 text-xs font-medium text-gray-600 dark:bg-white/5 dark:text-gray-300" aria-hidden="true">
        <span>{{ t('collectionHealth.accounts') }}</span><span>{{ t('collectionHealth.statementsShort') }}</span><span>{{ t('collectionHealth.balanceShort') }}</span>
      </div>
      <details v-for="account in ordered" :id="'collection-'+account.kind+'-'+account.id" :key="account.kind + account.id" class="account border-b border-gray-200 dark:border-white/10">
        <summary class="columns row rounded-lg hover:bg-gray-50 dark:hover:bg-white/5">
          <span class="account-name">
            <i class="light" :data-signal="account.signal" aria-hidden="true" />
            <span>
              <span class="sr-only">{{ t('collectionHealth.' + account.kind) }} · </span>{{ account.name }}
              <span v-if="account.last4 && !account.name.includes(account.last4)" class="text-xs font-normal"> · {{ account.last4 }}</span>
              <span class="sr-only"> · {{ t('collectionHealth.' + account.signal) }}</span>
            </span>
          </span>
          <span v-for="lane in account.lanes" :key="lane.kind" :class="['lane-value', lane.kind]" :data-signal="lane.signal">
            <span class="lane-label">{{ t(lane.kind === 'statement' ? 'collectionHealth.statementsShort' : 'collectionHealth.balanceShort') }}</span>
            <span>{{ laneStatus(lane) }}</span>
          </span>
          <span v-if="account.kind === 'card'" class="not-applicable text-gray-500"><span aria-hidden="true">—</span><span class="sr-only">{{ t('collectionHealth.noBalance') }}</span></span>
          <ChevronDown class="chevron" :size="16" aria-hidden="true" />
        </summary>
        <div class="lanes">
          <article v-for="lane in account.lanes" :key="lane.kind" class="rounded-xl bg-gray-50 p-3 dark:bg-black/20">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="text-sm font-semibold">{{ t('collectionHealth.' + lane.kind) }}</h3>
              <span class="lane-value" :data-signal="lane.signal">{{ t('collectionHealth.' + lane.signal) }}</span>
            </div>
            <template v-if="lane.signal !== 'off'">
              <p v-if="lane.stale" class="mt-2 text-sm">{{ t('collectionHealth.overdue') }}</p>
              <p v-if="lane.failures" class="mt-2 text-sm">{{ t('collectionHealth.failures', { n: lane.failures }) }}</p>
              <p v-if="lane.recovery" class="mt-2 text-sm">{{ t('collectionHealth.recovery', { n: lane.recovery }) }}</p>
              <p class="mt-2 text-xs text-gray-600 dark:text-gray-300">{{ t('collectionHealth.lastSuccess', { time: lane.lastSuccess ? clock(lane.lastSuccess) : t('collectionHealth.none') }) }}</p>
              <ul v-if="lane.recent.length" :aria-label="t('collectionHealth.recent')" class="history mt-2">
                <li v-for="(run,index) in lane.recent" :key="index" class="flex justify-between gap-2">
                  <time :datetime="new Date(run.at).toISOString()">{{ clock(run.at) }}</time>
                  <span>{{ t('collectionHealth.' + run.state) }}</span>
                </li>
              </ul>
            </template>
          </article>
        </div>
      </details>
      <footer class="mt-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-2 text-xs text-gray-600 dark:text-gray-300">
        <p>{{ t('collectionHealth.updated', { time: clock(report.checkedAt) }) }}</p>
        <details class="legend"><summary>{{ t('collectionHealth.legend') }}</summary><p class="mt-1 max-w-md leading-relaxed">{{ t('collectionHealth.rules') }}</p></details>
      </footer>
    </template>
    <CollectionSlackSettings v-if="report" :key="tokenClaims(user.token)?.userId" :accounts="report.accounts" />
  </section>
</template>

<script setup lang="ts">
import { ChevronDown, RefreshCw } from 'lucide-vue-next'
import { useUserStore } from '~/stores/user'
import { tokenClaims } from '~/utils/auth-session'
import type { accountHealth } from '~/server/services/financeAccountHealth'

type Report = Awaited<ReturnType<typeof accountHealth>>
type Lane = Report['accounts'][number]['lanes'][number]
const { t, locale } = useI18n()
const user = useUserStore()
const report = ref<Report | null>(null)
const busy = ref(false)
const error = ref(false)
const priorities = { red:0, yellow:1, waiting:2, green:3, off:4 }
const ordered = computed(() => [...(report.value?.accounts || [])].sort((a,b) => priorities[a.signal] - priorities[b.signal]))
const overview = computed(() => {
  const accounts = report.value?.accounts || []
  const count = accounts.filter(a => a.signal === 'red' || a.signal === 'yellow').length
  if (count) return t('collectionHealth.attentionCount', { count, total: accounts.length })
  return t(accounts.every(a => a.signal === 'green') ? 'collectionHealth.allHealthy' : 'collectionHealth.registered', { total: accounts.length })
})
const formatter = computed(() => new Intl.DateTimeFormat(locale.value, {
  timeZone:'Asia/Tokyo', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
}))
const clock = (at: number) => formatter.value.format(at)
function laneStatus(lane: Lane) {
  if (lane.signal === 'red' || lane.signal === 'yellow') {
    if (lane.stale) return t('collectionHealth.lateShort')
    if (lane.failures) return t('collectionHealth.failures', { n:lane.failures })
    if (lane.recovery) return t('collectionHealth.recoveringShort', { n:lane.recovery })
  }
  return t('collectionHealth.' + lane.signal)
}
let generation = 0
const route = useRoute()
watch([() => route.hash, () => report.value?.accounts.some(a => '#collection-'+a.kind+'-'+a.id === route.hash)], async () => {
  if (!import.meta.client || !/^#collection-(bank|card)-[a-f0-9]{24}$/.test(route.hash)) return
  await nextTick()
  const row = document.getElementById(route.hash.slice(1))
  if (row instanceof HTMLDetailsElement && !row.open) {
    row.open = true
    row.scrollIntoView({block:'center'})
  }
},{flush:'post'})
async function refresh() {
  if (!user.token || busy.value) return
  const id = generation
  busy.value = true
  try {
    const result = await $fetch<Report>('/api/finance/account-health', { headers:user.authHeader })
    if (id === generation) { report.value = result; error.value = false }
  } catch {
    if (id === generation) error.value = true
  } finally {
    if (id === generation) busy.value = false
  }
}
function whenVisible() { if (!document.hidden) void refresh() }
let interval: ReturnType<typeof setInterval>
let stop: (() => void) | undefined
onMounted(() => {
  user.initAuth()
  stop = watch(() => user.token, (token, previous) => {
    generation++
    busy.value = false
    const owner = tokenClaims(token)?.userId
    if (!owner || owner !== tokenClaims(previous)?.userId) {
      report.value = null
      error.value = false
    }
    // The store sets the token before the session ID on an account switch.
    // Clear the old owner's rows immediately, then fetch with the settled session.
    void nextTick(refresh)
  }, { immediate:true, flush:'sync' })
  interval = setInterval(whenVisible, 60000)
  document.addEventListener('visibilitychange', whenVisible)
})
onBeforeUnmount(() => {
  generation++
  stop?.()
  clearInterval(interval)
  document.removeEventListener('visibilitychange', whenVisible)
})
</script>

<style scoped>
.columns { display:grid; grid-template-columns:minmax(9rem,1.35fr) minmax(6rem,1fr) minmax(6rem,1fr) 1rem; gap:.75rem; align-items:center; padding-inline:.65rem }
.column-labels { padding-block:.5rem }
.row { padding-block:.9rem; cursor:pointer; list-style:none }
.row::-webkit-details-marker { display:none }
.row:focus-visible,.refresh:focus-visible,.legend summary:focus-visible { outline:2px solid currentColor; outline-offset:2px }
.account-name { display:flex; align-items:center; gap:.65rem; min-width:0; font-size:1rem; font-weight:600; overflow-wrap:anywhere }
.light { width:.7rem; height:.7rem; flex:none; border-radius:50%; border:1px solid #64748b }
.light[data-signal="green"] { background:#15945c; border-color:#117447 }
.light[data-signal="yellow"] { background:#f6ba24; border-color:#946200 }
.light[data-signal="red"] { background:#df4648; border-color:#bd3338 }
.lane-value { font-size:.875rem; font-weight:500; overflow-wrap:anywhere }
.lane-value[data-signal="green"] { color:#146542 }
.lane-value[data-signal="yellow"] { color:#835106 }
.lane-value[data-signal="red"] { color:#b12a31; font-weight:600 }
:is(.dark *) .lane-value[data-signal="green"] { color:#86dfaf }
:is(.dark *) .lane-value[data-signal="yellow"] { color:#f9cd72 }
:is(.dark *) .lane-value[data-signal="red"] { color:#ff9f9f }
.lane-label { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }
.legend summary { cursor:pointer; text-decoration:underline; text-underline-offset:.2em }
.legend[open] { flex-basis:100% }
@container omf-page (max-width:639px) {
  .column-labels,.not-applicable { display:none }
  .account:first-of-type { margin-top:.75rem; border-top:1px solid; border-top-color:inherit }
  .row { display:flex; flex-wrap:wrap; gap:.4rem .85rem; position:relative; padding:.8rem 1.6rem .8rem .2rem }
  .account-name { width:100% }
  .row .statement { margin-left:1.35rem }
  .lane-label { position:static; width:auto; height:auto; clip-path:none; margin-right:.25rem; font-size:.75rem; color:#536173 }
  :is(.dark *) .lane-label { color:#cbd5e1 }
  .row .chevron { position:absolute; top:.92rem; right:.1rem }
}
.account[open] > .row .chevron { transform:rotate(180deg) }
.lanes { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr)); gap:.65rem; margin-bottom:.8rem }
.history { border-top:1px solid #94a3b84d; font-size:.75rem; font-variant-numeric:tabular-nums }
.history li { padding-top:.28rem }
</style>

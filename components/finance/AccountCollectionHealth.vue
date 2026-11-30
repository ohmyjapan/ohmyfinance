<template>
  <section class="rounded-2xl border border-gray-200 bg-white p-4 text-gray-800 dark:border-white/10 dark:bg-white/5 dark:text-gray-100 sm:p-6" aria-labelledby="collection-health-title">
    <header class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 id="collection-health-title" class="text-lg font-semibold">{{ t('collectionHealth.title') }}</h2>
        <p v-if="report" class="mt-1 text-xs text-gray-600 dark:text-gray-300">{{ t('collectionHealth.updated', { time: clock(report.checkedAt) }) }}</p>
      </div>
      <button type="button" class="refresh rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium dark:border-white/20" :disabled="busy" @click="refresh">
        {{ t('collectionHealth.refresh') }}
      </button>
    </header>
    <p v-if="error" role="alert" class="mt-3 text-sm text-red-700 dark:text-red-300">{{ t(report ? 'collectionHealth.staleReport' : 'collectionHealth.error') }}</p>
    <p v-if="!report && !error" role="status" class="mt-3 text-sm">{{ t('collectionHealth.loading') }}</p>
    <p v-if="report && !report.accounts.length" class="mt-3 text-sm">{{ t('collectionHealth.empty') }}</p>
    <template v-if="report?.accounts.length">
      <details v-for="account in ordered" :key="account.kind + account.id" class="account border-b border-gray-200 dark:border-white/10">
        <summary class="row">
          <span class="account-name">
            <component :is="account.kind === 'bank' ? Landmark : CreditCard" :size="17" aria-hidden="true" />
            <span>
              <span class="sr-only">{{ t('collectionHealth.' + account.kind) }} · </span>{{ account.name }}
              <span v-if="account.last4 && !account.name.includes(account.last4)" class="text-xs font-normal"> · {{ account.last4 }}</span>
              <small v-for="lane in account.lanes.filter(l => l.signal === 'red' || l.signal === 'yellow')" :key="lane.kind" class="block text-xs font-normal text-gray-600 dark:text-gray-300">
                {{ t('collectionHealth.' + lane.kind) }} · {{ problem(lane) }}
              </small>
            </span>
          </span>
          <span class="signal" :data-signal="account.signal"><i aria-hidden="true" />{{ t('collectionHealth.' + account.signal) }}</span>
          <ChevronDown class="chevron" :size="16" aria-hidden="true" />
        </summary>
        <div class="lanes">
          <article v-for="lane in account.lanes" :key="lane.kind" class="rounded-xl bg-gray-50 p-3 dark:bg-black/20">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="text-sm font-semibold">{{ t('collectionHealth.' + lane.kind) }}</h3>
              <span class="signal" :data-signal="lane.signal"><i aria-hidden="true" />{{ t('collectionHealth.' + lane.signal) }}</span>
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
      <p class="mt-3 text-xs leading-relaxed text-gray-600 dark:text-gray-300">{{ t('collectionHealth.rules') }}</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { ChevronDown, CreditCard, Landmark } from 'lucide-vue-next'
import { useUserStore } from '~/stores/user'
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
const formatter = computed(() => new Intl.DateTimeFormat(locale.value, {
  timeZone:'Asia/Tokyo', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
}))
const clock = (at: number) => formatter.value.format(at)
function problem(lane: Lane) {
  if (lane.stale) return t('collectionHealth.overdue')
  if (lane.failures) return t('collectionHealth.failures', { n:lane.failures })
  return t('collectionHealth.recovery', { n:lane.recovery })
}
let generation = 0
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
  stop = watch(() => user.token, () => {
    generation++
    busy.value = false
    report.value = null
    error.value = false
    void refresh()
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
.account:first-of-type { margin-top:.85rem; border-top:1px solid; border-top-color:inherit }
.row { display:grid; grid-template-columns:minmax(0,1fr) auto 1rem; align-items:center; gap:.75rem; padding:.85rem .15rem; cursor:pointer; list-style:none }
.row::-webkit-details-marker { display:none }
.row:focus-visible,.refresh:focus-visible { outline:2px solid currentColor; outline-offset:3px }
.account-name { display:flex; align-items:center; gap:.65rem; font-size:.9375rem; font-weight:600; overflow-wrap:anywhere }
.account-name svg { flex:none; opacity:.65 }
.signal { display:inline-flex; align-items:center; gap:.4rem; font-size:.8125rem; font-weight:600 }
.signal i { width:.62rem; height:.62rem; flex:none; border:1px solid currentColor; border-radius:50%; color:#64748b }
[data-signal="green"] i { background:#168354; color:#168354 }
[data-signal="yellow"] i { background:#f6ba24; color:#946200 }
[data-signal="red"] i { background:#dc4141; color:#bc2929 }
.account[open] > .row .chevron { transform:rotate(180deg) }
.lanes { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr)); gap:.65rem; margin-bottom:.8rem }
.history { border-top:1px solid #94a3b84d; font-size:.75rem; font-variant-numeric:tabular-nums }
.history li { padding-top:.28rem }
</style>

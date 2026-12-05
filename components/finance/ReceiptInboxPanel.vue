<template>
  <section v-if="items.length || error" class="card mb-6 p-4 sm:p-6" data-receipt-inbox>
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 class="text-sm font-semibold text-gray-900 dark:text-gray-100">メール受信した領収書</h2>
        <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">{{ accountName }} · カード専用アドレスに転送されたPDFを明細と照合します（未添付 {{ pendingCount }}件）。</p>
      </div>
      <button type="button" class="btn btn-secondary text-xs" :disabled="busy" @click="load">更新</button>
    </div>

    <p v-if="error" role="alert" class="mt-3 text-sm text-red-600 dark:text-red-400">{{ error }}</p>
    <p v-if="notice" role="status" class="mt-3 text-xs text-green-700 dark:text-green-400">{{ notice }}</p>

    <details v-if="unreadItems.length" class="mt-4 border-t border-gray-200 pt-3 dark:border-white/10" open>
      <summary class="cursor-pointer text-sm font-medium text-gray-800 dark:text-gray-100">未読み取り・読み取り中 <span class="ml-2 text-gray-500">{{ unreadItems.length }}件</span></summary>
      <article v-for="item in unreadItems" :key="item.id" class="mt-3 rounded-xl border border-gray-200 p-3 dark:border-white/10">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="break-words text-sm font-medium text-gray-900 dark:text-gray-100">{{ item.name }}</p>
          <span class="rounded-md bg-gray-100 px-2 py-0.5 text-xs text-gray-600 dark:bg-white/10 dark:text-gray-300">{{ readingLabel(item.reading?.state) }}</span>
        </div>
        <p v-if="item.source?.subject || item.source?.from" class="mt-1 break-words text-xs text-gray-500 dark:text-gray-400">
          {{ [item.source?.subject, item.source?.from].filter(Boolean).join(' · ') }}
        </p>
        <div class="mt-3 flex flex-wrap gap-2">
          <button v-if="['idle','failed','stale'].includes(item.reading?.state || 'idle')" type="button" class="btn btn-primary text-xs" :disabled="busy || !item.connected" @click="queueExtract(item)">
            {{ item.connected ? '読み取る' : '読み取りワーカー未接続' }}
          </button>
          <button type="button" class="btn btn-secondary text-xs" :disabled="busy" @click="openFile(item)">PDF確認</button>
          <button type="button" class="btn btn-secondary text-xs" :disabled="busy" @click="ignoreItem(item)">無視</button>
        </div>
      </article>
    </details>

    <details v-for="group in groups.filter(g => g.entries.length)" :key="group.key" class="mt-4 border-t border-gray-200 pt-3 dark:border-white/10" :open="group.key === 'candidate'">
      <summary class="cursor-pointer text-sm font-medium text-gray-800 dark:text-gray-100">{{ group.label }} <span class="ml-2 text-gray-500">{{ group.entries.length }}件</span></summary>
      <article v-for="entry in group.entries" :key="entry.item.id + ':' + entry.match.record" class="mt-3 rounded-xl border border-gray-200 p-3 dark:border-white/10">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="break-words text-sm font-medium text-gray-900 dark:text-gray-100">{{ entry.item.name }} · 記録 {{ entry.match.record + 1 }}</p>
          <div class="flex gap-2">
            <button type="button" class="text-xs text-primary-main hover:underline" :disabled="busy" @click="openFile(entry.item)">PDF確認</button>
            <button v-if="entry.item.status !== 'attached'" type="button" class="text-xs text-gray-500 hover:text-red-500" :disabled="busy" @click="ignoreItem(entry.item)">無視</button>
          </div>
        </div>
        <p class="mt-1 break-words text-xs text-gray-600 dark:text-gray-300">{{ recordSummary(entry) }}</p>
        <p v-if="!entry.match.matches.length" class="mt-2 text-xs text-amber-700 dark:text-amber-400">一致する明細候補が見つかりませんでした。</p>
        <div v-for="m in entry.match.matches" :key="m.importId + ':' + m.line" class="mt-3 border-t border-gray-200 pt-3 dark:border-white/10">
          <p class="break-words text-sm text-gray-900 dark:text-gray-100">
            {{ m.description }} · {{ m.date }} · {{ yen(m.amount) }}
            <span v-if="m.foreignAmount" class="ml-1 text-xs text-gray-500">({{ m.foreignAmount }})</span>
          </p>
          <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">{{ m.signals.join('・') }}</p>
          <p v-if="m.conflicts.length" class="mt-1 text-xs text-amber-700 dark:text-amber-400">{{ m.conflicts.join('・') }}</p>
          <NuxtLink v-if="entry.item.attached && entry.item.attached.importId === m.importId && entry.item.attached.line === m.line" :to="'/mapping-draft/' + m.importId + '/' + m.line" class="mt-2 inline-block py-1 text-xs text-primary-main">添付済みの下書きを確認 →</NuxtLink>
          <button v-else-if="entry.item.status !== 'attached'" type="button" class="btn btn-secondary mt-2 text-xs" :disabled="busy" @click="prepareAttach(entry, m)">この明細への添付を確認</button>
        </div>
      </article>
    </details>

    <div v-if="choice" class="mt-4 rounded-xl border border-primary-main/20 bg-primary-main/5 p-4 text-sm" data-confirm-inbox-attach>
      <p class="break-words text-gray-900 dark:text-gray-100">「{{ choice.item.name }}」の記録 {{ choice.record + 1 }} を「{{ choice.description }}」の資料として添付します。</p>
      <p v-if="choice.conflicts.length" class="mt-2 text-xs text-amber-700 dark:text-amber-400">{{ choice.conflicts.join('・') }}。相違を確認してから添付してください。</p>
      <div class="mt-3 flex flex-wrap gap-3">
        <button type="button" class="btn btn-primary text-xs" :disabled="busy" @click="confirmAttach">この明細に添付</button>
        <button type="button" class="btn btn-secondary text-xs" :disabled="busy" @click="choice = null">戻る</button>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { useUserStore } from '~/stores/user'

const props = defineProps<{ accountId: string; accountName: string; importId?: string }>()
const user = useUserStore()
const items = ref<any[]>([])
const busy = ref(false)
const error = ref('')
const notice = ref('')
const choice = ref<any>(null)

const pendingCount = computed(() => items.value.filter(i => i.status !== 'attached').length)
const unreadItems = computed(() => items.value.filter(i => i.reading?.state !== 'ready'))
const groups = computed(() => [
  { key: 'candidate', label: '一致候補' },
  { key: 'ambiguous', label: '同じ条件の明細が複数' },
  { key: 'review', label: '追加確認が必要' },
  { key: 'unmatched', label: '照合情報が不足' }
].map(g => ({
  ...g,
  entries: items.value
    .filter(item => item.reading?.state === 'ready')
    .flatMap(item => (item.matches || []).filter((m: any) => m.status === g.key).map((match: any) => ({ item, match })))
})))

const yen = (n: number) => new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'JPY' }).format(n)
const readingLabel = (state?: string) => ({ idle: '未読み取り', queued: '待機中', working: '読み取り中', failed: '読み取り失敗', stale: '再読み取り必要', ready: '読み取り済み' }[state || 'idle'] || '未読み取り')

const recordSummary = (entry: any) => {
  const rec = entry.item.reading?.records?.find((r: any) => r.index === entry.match.record)
  if (!rec) return ''
  const map = Object.fromEntries((rec.fields || []).map((f: any) => [f.key, f.value]))
  return [
    map.merchant || map.companyInfo,
    map.date,
    map.total !== undefined ? `${map.total} ${map.currency || ''}`.trim() : null,
    map.taxRate !== undefined ? `税率${map.taxRate}%` : null,
    map.invoiceNumber
  ].filter(Boolean).join(' · ')
}

async function load() {
  if (!props.accountId) return
  busy.value = true
  error.value = ''
  try {
    const query = props.importId ? { importId: props.importId } : {}
    const r: any = await $fetch(`/api/receipt-intake/accounts/${props.accountId}/items`, { headers: user.authHeader, query })
    items.value = r.items || []
  } catch (e: any) {
    error.value = e.data?.statusMessage || 'メール受信した領収書を取得できません。'
  } finally {
    busy.value = false
  }
}

async function queueExtract(item: any) {
  busy.value = true; error.value = ''; notice.value = ''
  try {
    await $fetch(`/api/receipt-intake/items/${item.id}/extract`, { method: 'POST', headers: user.authHeader, body: { hash: item.hash } })
    notice.value = `「${item.name}」の読み取りを予約しました。`
    await load()
  } catch (e: any) {
    error.value = e.data?.statusMessage || '読み取りを開始できませんでした。'
  } finally {
    busy.value = false
  }
}

async function openFile(item: any) {
  try {
    const blob: Blob = await $fetch(`/api/receipt-intake/items/${item.id}/file`, { headers: user.authHeader, responseType: 'blob' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank', 'noopener')
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  } catch (e: any) {
    error.value = e.data?.statusMessage || 'PDFを開けませんでした。'
  }
}

async function prepareAttach(entry: any, m: any) {
  busy.value = true; error.value = ''; notice.value = ''; choice.value = null
  try {
    const draft: any = await $fetch(`/api/finance/imports/${m.importId}/drafts/${m.line}`, { headers: user.authHeader })
    if (draft.locked) throw Error('この明細は登録済みのため添付できません。')
    choice.value = {
      item: entry.item,
      record: entry.match.record,
      importId: m.importId,
      line: m.line,
      description: m.description,
      conflicts: m.conflicts || [],
      revision: draft.revision,
      key: draft.key,
      sourceHash: draft.sourceHash,
      extractionJobId: entry.item.reading?.jobId || null
    }
  } catch (e: any) {
    error.value = e.data?.statusMessage || e.message || '明細の下書きを確認できませんでした。'
  } finally {
    busy.value = false
  }
}

async function confirmAttach() {
  if (!choice.value) return
  busy.value = true; error.value = ''; notice.value = ''
  try {
    const c = choice.value
    await $fetch(`/api/receipt-intake/items/${c.item.id}/attach`, {
      method: 'POST',
      headers: user.authHeader,
      body: {
        hash: c.item.hash,
        record: c.record,
        importId: c.importId,
        line: c.line,
        revision: c.revision,
        key: c.key,
        sourceHash: c.sourceHash,
        extractionJobId: c.extractionJobId,
        confirm: true
      }
    })
    choice.value = null
    notice.value = '領収書を明細に添付しました。'
    await load()
  } catch (e: any) {
    error.value = e.data?.statusMessage || '添付を完了できませんでした。更新して再確認してください。'
    choice.value = null
  } finally {
    busy.value = false
  }
}

async function ignoreItem(item: any) {
  busy.value = true; error.value = ''; notice.value = ''
  try {
    await $fetch(`/api/receipt-intake/items/${item.id}/ignore`, { method: 'POST', headers: user.authHeader })
    notice.value = `「${item.name}」を一覧から非表示にしました。`
    await load()
  } catch (e: any) {
    error.value = e.data?.statusMessage || '非表示にできませんでした。'
  } finally {
    busy.value = false
  }
}

onMounted(load)
</script>

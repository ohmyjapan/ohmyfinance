<template>
  <div>
    <!-- Welcome Section -->
    <div class="mb-8">
      <div class="bg-gradient-to-r from-primary-main to-primary-dark dark:from-primary-dark dark:to-primary-dark/80 rounded-2xl p-6 text-white relative overflow-hidden">
        <!-- Decorative orbs -->
        <div class="absolute -top-10 -right-10 w-40 h-40 bg-white/10 rounded-full blur-2xl"></div>
        <div class="absolute -bottom-8 -left-8 w-32 h-32 bg-white/5 rounded-full blur-2xl"></div>

        <div class="navi-page-header relative z-10">
          <div class="break-words">
            <h1 class="text-2xl font-bold mb-1">
              {{ dashboardData?.user?.name ? `${t('dashboard.welcome')}, ${dashboardData.user.name}` : t('dashboard.title') }}
            </h1>
            <p class="text-primary-light">
              {{ dashboardData?.organization?.name || t('dashboard.overview') }}
            </p>
            <div v-if="dashboardData?.organization" class="mt-2 flex items-center gap-2">
              <span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-white/20 text-white">
                {{ getOrganizationTypeLabel(dashboardData.organization.type) }}
              </span>
              <span class="text-sm text-primary-light">
                {{ t('dashboard.recentActivityCount', { count: dashboardData?.stats?.recentActivityCount || 0 }) }}
              </span>
            </div>
          </div>
          <div class="navi-hero-stats">
            <div class="flex items-center gap-4">
              <div class="text-right">
                <p class="text-sm text-primary-light">{{ t('dashboard.totalTransactions') }}</p>
                <p :data-dashboard-total="dashboardData?.stats?.total?.count ?? ''" class="text-3xl font-bold font-mono">{{ dashboardData?.stats?.total?.count || 0 }}</p>
              </div>
              <div class="w-px h-12 bg-white/30"></div>
              <div class="text-right">
                <p class="text-sm text-primary-light">{{ t('dashboard.upcomingPayments') }}</p>
                <p class="text-3xl font-bold font-mono">{{ dashboardData?.stats?.upcomingPaymentsCount || 0 }}</p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- No Organization Prompt -->
      <div v-if="!isLoading && dashboardData && !dashboardData.hasOrganization" class="mt-4 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-2xl p-4">
        <div class="flex items-start gap-3">
          <div class="flex-shrink-0">
            <AlertCircle class="w-5 h-5 text-amber-500" />
          </div>
          <div class="flex-1">
            <h3 class="text-sm font-medium text-amber-800 dark:text-amber-200">
              {{ t('dashboard.noOrganization') }}
            </h3>
            <p class="mt-1 text-sm text-amber-700 dark:text-amber-300">
              {{ t('dashboard.noOrganizationDesc') }}
            </p>
            <div class="mt-3 flex gap-3">
              <NuxtLink
                to="/settings/organization/new"
                class="inline-flex items-center px-3 py-1.5 text-sm font-medium rounded-xl bg-amber-600 text-white hover:bg-amber-700 transition-colors"
              >
                {{ t('dashboard.createOrganization') }}
              </NuxtLink>
              <NuxtLink
                to="/settings/organization/join"
                class="inline-flex items-center px-3 py-1.5 text-sm font-medium rounded-xl bg-white dark:bg-white/5 text-amber-600 dark:text-amber-400 border border-amber-300 dark:border-amber-600 hover:bg-amber-50 dark:hover:bg-white/[0.07] transition-colors"
              >
                {{ t('dashboard.joinOrganization') }}
              </NuxtLink>
            </div>
          </div>
        </div>
      </div>
    </div>

    <AccountCollectionHealth class="mb-8" />

    <!-- Quick Stats Cards -->
    <div class="navi-summary-grid gap-6 mb-8">
      <StatCard
        :title="t('dashboard.expense')"
        :value="formatCurrency(dashboardData?.stats?.expense?.amount || 0)"
        icon="CreditCard"
        color="red"
      />

      <StatCard
        :title="t('dashboard.income')"
        :value="formatCurrency(dashboardData?.stats?.income?.amount || 0)"
        icon="DollarSign"
        color="green"
      />

      <StatCard
        :title="t('dashboard.receiptsCount')"
        :value="(dashboardData?.stats?.receiptsCount || 0).toString()"
        icon="FileText"
        color="red"
      />

      <StatCard
        :title="t('dashboard.receiptMatchRate')"
        :value="Math.round((dashboardData?.stats?.receiptMatchRate || 0) * 100) + '%'"
        icon="FileText"
        color="red"
      />
    </div>

    <!-- Quick Actions -->
    <div class="navi-action-grid gap-4 mb-8">
      <NuxtLink
        to="/transactions/upload"
        class="flex flex-col items-center gap-3 p-4 rounded-2xl border bg-white dark:bg-white/5 border-gray-200 dark:border-white/10 backdrop-blur-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-lg hover:border-primary-main/50 dark:hover:border-primary-main/30 touch-manipulation"
      >
        <div class="w-12 h-12 rounded-xl bg-primary-main/20 text-primary-main dark:text-primary-light flex items-center justify-center transition-transform duration-300 group-hover:scale-110">
          <Upload class="w-6 h-6" />
        </div>
        <span class="text-sm font-medium text-gray-700 dark:text-gray-200 text-center">{{ t('dashboard.uploadTransaction') }}</span>
      </NuxtLink>

      <NuxtLink
        to="/receipts/upload"
        class="flex flex-col items-center gap-3 p-4 rounded-2xl border bg-white dark:bg-white/5 border-gray-200 dark:border-white/10 backdrop-blur-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-lg hover:border-green-500/50 dark:hover:border-green-500/30 touch-manipulation"
      >
        <div class="w-12 h-12 rounded-xl bg-green-500/20 text-green-600 dark:text-green-400 flex items-center justify-center">
          <Receipt class="w-6 h-6" />
        </div>
        <span class="text-sm font-medium text-gray-700 dark:text-gray-200 text-center">{{ t('dashboard.uploadReceipt') }}</span>
      </NuxtLink>

      <NuxtLink
        to="/calendar"
        class="flex flex-col items-center gap-3 p-4 rounded-2xl border bg-white dark:bg-white/5 border-gray-200 dark:border-white/10 backdrop-blur-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-lg hover:border-blue-500/50 dark:hover:border-blue-500/30 touch-manipulation"
      >
        <div class="w-12 h-12 rounded-xl bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center">
          <Calendar class="w-6 h-6" />
        </div>
        <span class="text-sm font-medium text-gray-700 dark:text-gray-200 text-center">{{ t('dashboard.viewCalendar') }}</span>
      </NuxtLink>

      <NuxtLink
        to="/analytics"
        class="flex flex-col items-center gap-3 p-4 rounded-2xl border bg-white dark:bg-white/5 border-gray-200 dark:border-white/10 backdrop-blur-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-lg hover:border-amber-500/50 dark:hover:border-amber-500/30 touch-manipulation"
      >
        <div class="w-12 h-12 rounded-xl bg-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center">
          <BarChart3 class="w-6 h-6" />
        </div>
        <span class="text-sm font-medium text-gray-700 dark:text-gray-200 text-center">{{ t('dashboard.viewAnalytics') }}</span>
      </NuxtLink>
    </div>

    <!-- Recent Transactions Table -->
    <div class="rounded-2xl border bg-white dark:bg-white/5 border-gray-200 dark:border-white/10 backdrop-blur-sm overflow-hidden mb-8">
      <div class="p-6 border-b border-gray-200 dark:border-white/10 flex items-center justify-between">
        <div class="flex items-center gap-2">
          <CreditCard class="w-5 h-5 text-primary-main dark:text-primary-light" />
          <h2 class="text-lg font-semibold text-gray-800 dark:text-gray-100">{{ t('dashboard.recentTransactions') }}</h2>
        </div>
        <NuxtLink
          to="/transactions"
          class="text-sm text-primary-main hover:text-primary-dark dark:text-primary-light dark:hover:text-primary-main font-medium"
        >
          {{ t('common.viewAll') }} →
        </NuxtLink>
      </div>

      <div v-if="isLoading" class="p-8 text-center text-gray-500">
        <div class="flex items-center justify-center gap-2">
          <Loader2 class="w-5 h-5 animate-spin" />
          <span>{{ t('common.loading') }}</span>
        </div>
      </div>

      <div v-else-if="!recentTransactions || recentTransactions.length === 0" class="p-8 text-center text-gray-500">
        <FileText class="w-12 h-12 mx-auto mb-3 text-gray-300 dark:text-gray-600" />
        <p>{{ t('dashboard.noTransactions') }}</p>
        <NuxtLink
          to="/transactions/upload"
          class="mt-3 inline-flex items-center px-4 py-2 text-sm font-medium rounded-xl bg-primary-main text-white hover:bg-primary-dark transition-colors touch-manipulation"
        >
          {{ t('dashboard.uploadFirst') }}
        </NuxtLink>
      </div>

      <div v-else class="navi-table-scroll" tabindex="0" role="region" :aria-label="t('dashboard.recentTransactions')">
      <table class="min-w-full divide-y divide-gray-200 dark:divide-white/10">
        <thead class="bg-gray-50 dark:bg-white/5">
          <tr>
            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase">{{ t('transactions.date') }}</th>
            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase">{{ t('transactions.type') }}</th>
            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase">{{ t('transactions.category') }}</th>
            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase">{{ t('transactions.amount') }}</th>
            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase">{{ t('transactions.status') }}</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-gray-200 dark:divide-white/10">
          <tr
            v-for="tx in recentTransactions"
            :key="tx._id || tx.id"
            class="hover:bg-gray-50 dark:hover:bg-white/[0.07] cursor-pointer"
            @click="navigateToTransaction(tx._id || tx.id)"
          >
            <td class="px-6 py-4 whitespace-nowrap text-sm text-gray-900 dark:text-gray-100">
              {{ formatDate(tx.date) }}
            </td>
            <td class="px-6 py-4 whitespace-nowrap">
              <span :class="[
                'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium',
                tx.type === '入金' ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400' : 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400'
              ]">
                {{ tx.type || '支出' }}
              </span>
            </td>
            <td class="px-6 py-4 whitespace-nowrap text-sm text-gray-900 dark:text-gray-100">
              {{ tx.accountCategoryId?.name || '-' }}
            </td>
            <td class="px-6 py-4 whitespace-nowrap text-sm font-medium font-mono" :class="tx.type === '入金' ? 'text-green-600 dark:text-green-400' : 'text-gray-900 dark:text-gray-100'">
              {{ formatCurrency(tx.amount) }}
            </td>
            <td class="px-6 py-4 whitespace-nowrap">
              <span :class="getStatusClass(tx.status)">
                {{ getStatusLabel(tx.status) }}
              </span>
            </td>
          </tr>
        </tbody>
      </table>
      </div>

      <div v-if="recentTransactions && recentTransactions.length > 0" class="p-4 border-t border-gray-200 dark:border-white/10 bg-gray-50 dark:bg-white/5">
        <div class="flex items-center justify-between">
          <p class="text-sm text-gray-600 dark:text-gray-400">
            {{ t('common.showing') }} {{ recentTransactions.length }} {{ t('common.of') }} {{ dashboardData?.stats?.total?.count || 0 }} {{ t('transactions.title').toLowerCase() }}
          </p>
          <NuxtLink
            to="/transactions"
            class="text-sm text-primary-main hover:text-primary-dark dark:text-primary-light"
          >
            {{ t('common.viewAll') }} →
          </NuxtLink>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import {
  CreditCard,
  FileText,
  DollarSign,
  Upload,
  Receipt,
  Calendar,
  BarChart3,
  AlertCircle,
  Loader2
} from 'lucide-vue-next'
import { useUserStore } from '~/stores/user'
import { useAssistantStore } from '~/stores/assistant'
import { tokenClaims } from '~/utils/auth-session'

const { t } = useI18n()
const router = useRouter()
const userStore = useUserStore()
const assistant = useAssistantStore()

// State
const isLoading = ref(true)
const dashboardData = ref<any>(null)

// Computed
const recentTransactions = computed(() => dashboardData.value?.recentTransactions || [])

// Fetch data on mount; a later reload (after a saved Navi company action) keeps the page and the open conversation in place.
let statsTicket = 0
const loadDashboard = async (quiet = false) => {
  const ticket = ++statsTicket, scope = tokenClaims(userStore.token)
  if (!quiet) isLoading.value = true
  try {
    const data = await $fetch<any>('/api/dashboard/stats', {
      headers: userStore.authHeader
    }).catch(() => null)
    const current = tokenClaims(userStore.token)
    if (data && ticket === statsTicket && scope?.userId === current?.userId && scope?.organizationId === current?.organizationId) {
      dashboardData.value = data
    }
  } catch (error) {
    console.error('Failed to load dashboard data:', error)
  } finally {
    if (ticket === statsTicket) isLoading.value = false
  }
}
onMounted(async () => {
  // Ensure auth is initialized from localStorage before making API calls
  userStore.initAuth()
  await loadDashboard()
})
watch(() => assistant.companyResourceSequence, () => {
  const saved = assistant.companyResource, scope = tokenClaims(userStore.token)
  if (saved && saved.actorId === scope?.userId && saved.organizationId === scope?.organizationId && saved.kinds.some((k: string) => ['transaction', 'invoice', 'payment', 'budget', 'recurring'].includes(k))) loadDashboard(true)
})

// Navigate to transaction detail
const navigateToTransaction = (id: string) => {
  if (id) {
    router.push(`/transactions/${id}`)
  }
}

// Get organization type label
const getOrganizationTypeLabel = (type: string) => {
  const labels: Record<string, string> = {
    personal: t('organization.personal'),
    business: t('organization.business'),
    enterprise: t('organization.enterprise')
  }
  return labels[type] || type
}

// Format currency (JPY)
const formatCurrency = (value: number) => {
  return new Intl.NumberFormat('ja-JP', {
    style: 'currency',
    currency: 'JPY',
    maximumFractionDigits: 0
  }).format(value || 0)
}

// Format date
const formatDate = (dateStr: string) => {
  if (!dateStr) return '-'
  const date = new Date(dateStr)
  return date.toLocaleDateString('ja-JP', {
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  })
}

// Get status class
const getStatusClass = (status: string) => {
  const classes: Record<string, string> = {
    completed: 'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400',
    pending: 'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-400',
    processing: 'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400',
    failed: 'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400',
    cancelled: 'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-800 dark:bg-white/5 dark:text-gray-400'
  }
  return classes[status] || classes.pending
}

// Get status label
const getStatusLabel = (status: string) => {
  const labels: Record<string, string> = {
    completed: t('status.completed'),
    pending: t('status.pending'),
    processing: t('status.processing'),
    failed: t('status.failed'),
    cancelled: t('status.cancelled')
  }
  return labels[status] || status
}
</script>

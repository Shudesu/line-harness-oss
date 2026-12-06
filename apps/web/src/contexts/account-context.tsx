'use client'

import { createContext, useContext, useState, useEffect, useCallback } from 'react'
import type { ReactNode } from 'react'
import { api } from '@/lib/api'
import { useAuthStatus } from '@/contexts/auth-context'

const STORAGE_KEY = 'lh_selected_account'

export interface AccountWithStats {
  id: string
  channelId: string
  name: string
  displayName?: string
  pictureUrl?: string
  basicId?: string
  isActive: boolean
  country: string | null
  role: string | null
  displayOrder: number
  liffId?: string | null
  stats?: {
    friendCount: number
    activeScenarios: number
    messagesThisMonth: number
  }
}

interface AccountContextValue {
  accounts: AccountWithStats[]
  selectedAccountId: string | null
  selectedAccount: AccountWithStats | null
  setSelectedAccountId: (id: string) => void
  refreshAccounts: () => Promise<void>
  loading: boolean
  /** 一覧を正常に取得できたか。false のときの空配列は「未接続」ではなく「読めていない」。 */
  loaded: boolean
  /** 取得に成功し、かつ 0 件のとき true（通信失敗では false）。未接続の初回導線に使う */
  confirmedEmpty: boolean
}

const AccountContext = createContext<AccountContextValue | null>(null)

export function AccountProvider({ children }: { children: ReactNode }) {
  const [accounts, setAccounts] = useState<AccountWithStats[]>([])
  const authStatus = useAuthStatus()
  const [selectedAccountId, setSelectedAccountIdState] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [confirmedEmpty, setConfirmedEmpty] = useState(false)

  const setSelectedAccountId = useCallback((id: string) => {
    setSelectedAccountIdState(id)
    try {
      localStorage.setItem(STORAGE_KEY, id)
    } catch {
      // localStorage unavailable
    }
  }, [])

  const refreshAccounts = useCallback(async () => {
    try {
      const res = await api.lineAccounts.list()
      setLoaded(res.success === true)
      if (res.success && res.data.length > 0) {
        const list = res.data as AccountWithStats[]
        setAccounts(list)
        setConfirmedEmpty(false)

        // If current selection is invalid (e.g. deleted), fall back to first
        setSelectedAccountIdState((prev) => {
          if (prev && list.some((a) => a.id === prev)) return prev
          // Restore from localStorage or default to first
          let stored: string | null = null
          try {
            stored = localStorage.getItem(STORAGE_KEY)
          } catch {
            // localStorage unavailable
          }
          const valid = stored && list.some((a) => a.id === stored)
          return valid ? stored : list[0].id
        })
      } else {
        setAccounts([])
        setSelectedAccountIdState(null)
        setConfirmedEmpty(res.success)
      }
    } catch {
      // Failed to load accounts: a stale "confirmed empty" must not survive a failed refresh
      setLoaded(false)
      setConfirmedEmpty(false)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    // 認証が確定するまでアカウント一覧を取りに行かない（旧実装は
    // 未認証のまま叩いて失敗し、確定後に再取得されないことがあった）
    if (authStatus !== 'ok') return
    refreshAccounts()
  }, [authStatus, refreshAccounts])

  const selectedAccount = accounts.find((a) => a.id === selectedAccountId) ?? null

  return (
    <AccountContext.Provider
      value={{ accounts, selectedAccountId, selectedAccount, setSelectedAccountId, refreshAccounts, loading, loaded, confirmedEmpty }}
    >
      {children}
    </AccountContext.Provider>
  )
}

export function useAccount(): AccountContextValue {
  const ctx = useContext(AccountContext)
  if (!ctx) throw new Error('useAccount must be used within AccountProvider')
  return ctx
}

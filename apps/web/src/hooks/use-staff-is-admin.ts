'use client'
import { useEffect, useState } from 'react'
/** owner/admin としてログインしているか。UI の出し分けだけに使い、権限は Worker が判定する。 */
export function useStaffIsAdmin(): boolean {
  const [allowed, setAllowed] = useState(false)
  useEffect(() => {
    const update = () => {
      const role = localStorage.getItem('lh_staff_role')
      setAllowed(role === 'owner' || role === 'admin')
    }
    update()
    window.addEventListener('lh-auth-updated', update)
    window.addEventListener('storage', update)
    return () => { window.removeEventListener('lh-auth-updated', update); window.removeEventListener('storage', update) }
  }, [])
  return allowed
}

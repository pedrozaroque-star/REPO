'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import SurpriseLoader from '@/components/SurpriseLoader'

export default function HomePage() {
  const router = useRouter()
  
  useEffect(() => {
    router.push('/login')
  }, [router])

  return <SurpriseLoader fullScreen />
}
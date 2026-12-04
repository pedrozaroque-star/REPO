'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import SurpriseLoader from '@/components/SurpriseLoader'

export default function InventoryDashboard() {
    const router = useRouter()
    useEffect(() => {
        router.replace('/inventory/items')
    }, [router])

    return <SurpriseLoader fullScreen />
}

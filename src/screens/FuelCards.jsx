import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import * as XLSX from 'xlsx'
import { supabase } from '../supabase'
import { todayEAT, eatToISO, addDaysEAT } from '../lib/time'

export default function FuelCards({ profile }) {
  const user = profile?.user
  const powers = profile?.powers || {}
  const role = user?.role || 'attendant'

  const isCompanyPhone = role === 'company_phone'
  const isManager = ['admin', 'manager', 'supervisor'].includes(role)

  const canUpload = !isCompanyPhone && (isManager || role === 'ambassador' || powers.upload_fuelcards)
  const canDownload = !isCompanyPhone && (isManager || powers.export_performance)
  const canReassign = isManager

  const [tab, setTab] = useState('overview')
  const [loading, setLoading] = useState(true)
  const [firstLoad, setFirstLoad] = useState(true)
  const [errorMsg, setErrorMsg] = useState('')
  const [live, setLive] = useState(false)
  const [lastSync, setLastSync] = useState(null)

  // Modals
  const [openUpload, setOpenUpload] = useState(null)
  const [openReconcile, setOpenReconcile] = useState(false)

  // --- DATE & TIME FILTERS ---
  const today = todayEAT()
  const [filters, setFilters] = useState({
    fromDate: today,
    toDate: today,
    fromTime: '',
    toTime: '',
    uploadIds: null
  })

  const [salesRows, setSalesRows] = useState([])
  const [topupRows, setTopupRows] = useState([])
  const [appUsers, setAppUsers] = useState([])
  const [staffCodes, setStaffCodes] = useState({})
  const [staffRoles, setStaffRoles] = useState({})
  const [uploads, setUploads] = useState([])

  const loadSeq = useRef(0)

  // --- QUICK SET TO CURRENT SHIFT ---
  async function setToActiveShift() {
    if (!user?.station_id) return
    setLoading(true)

    const { data: openShifts } = await supabase
      .from('shifts')
      .select('*')
      .eq('station_id', user.station_id)
      .eq('status', 'open')
      .order('opened_at', { ascending: false })
      .limit(1)

    if (openShifts && openShifts.length > 0) {
      const s = openShifts[0]
      const openedAt = new Date(s.opened_at)
      const endedAt = s.closed_at ? new Date(s.closed_at) : new Date()

      const { data: shiftUploads } = await supabase
        .from('card_uploads')
        .select('id')
        .eq('station_id', user.station_id)
        .gte('uploaded_at', openedAt.toISOString())
        .lte('uploaded_at', endedAt.toISOString())

      const ids = shiftUploads ? shiftUploads.map(u => u.id) : []

      setFilters({
        fromDate: openedAt.toISOString().slice(0, 10),
        fromTime: openedAt.toTimeString().slice(0, 5),
        toDate: endedAt.toISOString().slice(0, 10),
        toTime: endedAt.toTimeString().slice(0, 5),
        uploadIds: ids
      })
    } else {
      alert('No active shift found.')
      setLoading(false)
    }
  }

  // --- LOAD DATA ---
  const loadAll = useCallback(async () => {
    const seq = ++loadSeq.current
    if (firstLoad) setLoading(true)
    setErrorMsg('')

    if (!user?.station_id) {
      setErrorMsg('No station assigned.')
      setLoading(false)
      return
    }

    try {
      let windowStartISO, windowEndISO

      if (filters.uploadIds && filters.uploadIds.length > 0) {
        const { data: s } = await supabase
          .from('card_sales')
          .select('*')
          .eq('station_id', user.station_id)
          .in('upload_id', filters.uploadIds)
          .order('txn_at', { ascending: false })
        if (seq === loadSeq.current) setSalesRows(s || [])

        const { data: t } = await supabase
          .from('card_topups')
          .select('*')
          .eq('station_id', user.station_id)
          .in('upload_id', filters.uploadIds)
          .order('txn_at', { ascending: false })
        if (seq === loadSeq.current) setTopupRows(t || [])

        const { data: au } = await supabase
          .from('app_users')
          .select('*')
          .eq('station_id', user.station_id)
          .order('txn_at', { ascending: false })
        if (seq === loadSeq.current) setAppUsers(au || [])
      } else {
        const tf = filters.fromTime
        const tt = filters.toTime
        const fromDate = filters.fromDate
        const toDate = filters.toDate

        if (tf && tt) {
          const [fh, fm] = tf.split(':').map(Number)
          const [th, tm] = tt.split(':').map(Number)
          const fromMin = fh * 60 + fm
          const toMin = th * 60 + tm

          if (fromMin <= toMin) {
            windowStartISO = eatToISO(fromDate, tf)
            windowEndISO = eatToISO(toDate, tt)
          } else {
            if (fromDate === toDate) {
              windowStartISO = eatToISO(fromDate, tf)
              windowEndISO = eatToISO(addDaysEAT(toDate, 1), tt)
            } else {
              windowStartISO = eatToISO(fromDate, tf)
              windowEndISO = eatToISO(toDate, tt)
            }
          }
        } else if (tf) {
          windowStartISO = eatToISO(fromDate, tf)
          windowEndISO = eatToISO(toDate, '23:59')
        } else if (tt) {
          windowStartISO = eatToISO(fromDate, '00:00')
          windowEndISO = eatToISO(toDate, tt)
        } else {
          windowStartISO = eatToISO(fromDate, '00:00')
          windowEndISO = eatToISO(toDate, '23:59')
        }

        const { data: s } = await supabase
          .from('card_sales')
          .select('*')
          .eq('station_id', user.station_id)
          .gte('txn_at', windowStartISO)
          .lte('txn_at', windowEndISO)
          .order('txn_at', { ascending: false })
        if (seq === loadSeq.current) setSalesRows(s || [])

        const { data: t } = await supabase
          .from('card_topups')
          .select('*')
          .eq('station_id', user.station_id)
          .gte('txn_at', windowStartISO)
          .lte('txn_at', windowEndISO)
          .order('txn_at', { ascending: false })
        if (seq === loadSeq.current) setTopupRows(t || [])

        const { data: au } = await supabase
          .from('app_users')
          .select('*')
          .eq('station_id', user.station_id)
          .gte('txn_at', windowStartISO)
          .lte('txn_at', windowEndISO)
          .order('txn_at', { ascending: false })
        let finalAppUsers = au || []

        if (finalAppUsers.length === 0 && (s || []).length > 0) {
          finalAppUsers = (s || [])
            .filter(r => String(r.staff_name || '').replace(/\s+/g, '').toLowerCase().includes('appuser'))
            .map(sr => ({
              id: sr.txn_id,
              txn_id: sr.txn_id,
              card_number: sr.card_number,
              customer_name: sr.customer_name,
              amount: sr.original_amount,
              txn_at: sr.txn_at,
              claimed_by: null,
              is_fallback: true
            }))
        }
        if (seq === loadSeq.current) setAppUsers(finalAppUsers)
      }

      const { data: u } = await supabase
        .from('card_uploads')
        .select('*')
        .eq('station_id', user.station_id)
        .order('uploaded_at', { ascending: false })
        .limit(20)
      if (seq === loadSeq.current) setUploads(u || [])

      const { data: codes } = await supabase
        .from('staff_codes')
        .select('user_id, code, color')
        .eq('station_id', user.station_id)

      const { data: staff } = await supabase
        .from('users')
        .select('id, name, role')
        .eq('station_id', user.station_id)

      const userMap = {}
      const roleMap = {}
      ;(staff || []).forEach(u => {
        if (u?.id) {
          userMap[u.id] = u.name || 'Staff'
          roleMap[u.name || 'Staff'] = u.role || 'attendant'
        }
      })

      const codeMap = {}
      ;(codes || []).forEach(c => {
        if (c?.user_id) {
          codeMap[c.user_id] = {
            name: userMap[c.user_id] || 'Staff',
            code: c.code || '—',
            color: c.color || '#64748B'
          }
        }
      })

      if (seq === loadSeq.current) {
        setStaffCodes(codeMap)
        setStaffRoles(roleMap)
        setLastSync(new Date())
      }
    } catch (e) {
      console.error('Crash caught:', e)
      if (seq === loadSeq.current) setErrorMsg(e.message || 'Could not load data')
    }
    if (seq === loadSeq.current) {
      setLoading(false)
      setFirstLoad(false)
    }
  }, [
    user?.station_id,
    filters.fromDate,
    filters.toDate,
    filters.fromTime,
    filters.toTime,
    filters.uploadIds,
    firstLoad
  ])

  useEffect(() => { loadAll() }, [loadAll])

  // ============================================================
  // REALTIME: live updates without refresh
  // ============================================================
  useEffect(() => {
    if (!user?.station_id) return

    let reloadTimer = null
    const scheduleReload = () => {
      if (reloadTimer) clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => { loadAll() }, 300)
    }

    const channel = supabase
      .channel(`live-fuelcards-${user.station_id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'app_users', filter: `station_id=eq.${user.station_id}` },
        (payload) => {
          setAppUsers(prev => {
            if (!prev.length) return prev
            if (payload.eventType === 'UPDATE') {
              const next = payload.new
              return prev.map(r => (r.txn_id === next.txn_id ? { ...r, ...next } : r))
            }
            if (payload.eventType === 'INSERT') {
              return prev.some(r => r.txn_id === payload.new.txn_id)
                ? prev.map(r => (r.txn_id === payload.new.txn_id ? { ...r, ...payload.new } : r))
                : [payload.new, ...prev]
            }
            if (payload.eventType === 'DELETE') {
              return prev.filter(r => r.txn_id !== payload.old.txn_id)
            }
            return prev
          })
          scheduleReload()
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'card_sales', filter: `station_id=eq.${user.station_id}` },
        scheduleReload
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'card_topups', filter: `station_id=eq.${user.station_id}` },
        scheduleReload
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'card_uploads', filter: `station_id=eq.${user.station_id}` },
        scheduleReload
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') setLive(true)
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') setLive(false)
      })

    return () => {
      if (reloadTimer) clearTimeout(reloadTimer)
      supabase.removeChannel(channel)
      setLive(false)
    }
  }, [user?.station_id, loadAll])

  // --- MAIN STATS ---
  const stats = useMemo(() => {
    let totalLiters = 0
    let totalSalesAmt = 0
    let totalTopupAmt = 0
    let bigTopups = 0
    let ambassadorSales = 0
    let attendantSales = 0

    salesRows.forEach(r => {
      const amt = Number(r?.original_amount || 0)
      totalLiters += Number(r?.quantity || 0)
      totalSalesAmt += amt
      const role2 = staffRoles[r.staff_name] || 'attendant'
      if (role2 === 'ambassador') ambassadorSales += amt
      else attendantSales += amt
    })

    topupRows.forEach(r => {
      const amt = Number(r?.top_up_amount || r?.amount || 0)
      totalTopupAmt += amt
      if (amt >= 100000) bigTopups++
    })

    return { totalLiters, totalSalesAmt, totalTopupAmt, bigTopups, ambassadorSales, attendantSales }
  }, [salesRows, topupRows, staffRoles])

  // --- CHART DATA ---
  const chartData = useMemo(() => {
    const map = {}
    const isAppUser = (name) => String(name || '').replace(/\s+/g, '').toLowerCase().includes('appuser')

    salesRows.forEach(r => {
      const rawName = String(r?.staff_name || '').trim()
      if (isAppUser(rawName)) return
      const name = rawName || 'Unknown'
      if (!map[name]) map[name] = { name, sales: 0, topups: 0 }
      map[name].sales += Number(r?.original_amount || 0)
    })

    topupRows.forEach(r => {
      const rawName = String(r?.staff_name || '').trim()
      if (isAppUser(rawName)) return
      const name = rawName || 'Unknown'
      if (!map[name]) map[name] = { name, sales: 0, topups: 0 }
      map[name].topups += Number(r?.top_up_amount || r?.amount || 0)
    })

    const sorted = Object.values(map).sort((a, b) => b.sales - a.sales).slice(0, 5)
    const maxVal = Math.max(...sorted.map(s => Math.max(s.sales, s.topups)), 1)

    return sorted.map(s => ({
      ...s,
      salesPct: (s.sales / maxVal) * 100,
      topupsPct: (s.topups / maxVal) * 100
    }))
  }, [salesRows, topupRows])

  // --- PER STAFF TABLE ---
  const staffPerformance = useMemo(() => {
    const map = {}
    const isAppUser = (name) => String(name || '').replace(/\s+/g, '').toLowerCase().includes('appuser')

    salesRows.forEach(r => {
      const rawName = String(r?.staff_name || '').trim()
      if (isAppUser(rawName)) return
      const name = rawName || 'Unknown'
      if (!map[name]) map[name] = { name, salesAmt: 0, liters: 0, topupAmt: 0, cards: new Set() }
      map[name].salesAmt += Number(r?.original_amount || 0)
      map[name].liters += Number(r?.quantity || 0)
      if (r?.card_number) map[name].cards.add(r.card_number)
    })

    topupRows.forEach(r => {
      const rawName = String(r?.staff_name || '').trim()
      if (isAppUser(rawName)) return
      const name = rawName || 'Unknown'
      if (!map[name]) map[name] = { name, salesAmt: 0, liters: 0, topupAmt: 0, cards: new Set() }
      map[name].topupAmt += Number(r?.top_up_amount || r?.amount || 0)
    })

    return Object.values(map).map(s => ({
      ...s,
      cardsCount: s.cards.size,
      difference: s.salesAmt - s.topupAmt
    })).sort((a, b) => b.salesAmt - a.salesAmt)
  }, [salesRows, topupRows])

  // Optimistic patch helper — updates a single app_users row in state immediately
  function patchAppUser(patch) {
    if (!patch || !patch.txn_id) return
    setAppUsers(prev =>
      prev.map(r => (r.txn_id === patch.txn_id ? { ...r, ...patch } : r))
    )
  }

  // Called by child tables after claim/reassign/unassign
  function handleAppUserChanged(patch) {
    if (patch) patchAppUser(patch)
    loadAll()
  }

  if (!user) return <div className="drops-empty">Loading…</div>
  if (firstLoad && loading) return <div className="drops-empty">Loading…</div>

  return (
    <div className="fuelcards-screen">
      <div className="fuelcards-head">
        <div>
          <h3>
            Fuel Cards
            {loading && !firstLoad && (
              <span style={{ marginLeft: 12, fontSize: 12, color: '#8ba0b9', fontWeight: 400 }}>
                <i className="fas fa-sync fa-spin" /> refreshing…
              </span>
            )}
            <span
              title={live ? 'Live updates connected' : 'Live updates offline'}
              style={{
                display: 'inline-block',
                marginLeft: 10,
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: live ? '#10b981' : '#94a3b8',
                boxShadow: live ? '0 0 0 4px rgba(16,185,129,0.18)' : 'none',
                verticalAlign: 'middle',
              }}
            />
          </h3>
          <div className="sub">
            Sales, Top-ups, and App User claims
            {lastSync && (
              <span style={{ marginLeft: 8, color: '#94a3b8' }}>
                · synced {lastSync.toLocaleTimeString('en-GB', { hour12: false })}
              </span>
            )}
          </div>
        </div>
        <div className="fuelcards-actions">
          {canUpload && (
            <>
              <button className="btn-ghost" onClick={() => setOpenUpload('sales')}>
                <i className="fas fa-upload" /> Sales
              </button>
              <button className="btn-primary" onClick={() => setOpenUpload('topups')}>
                <i className="fas fa-upload" /> Top-ups
              </button>
              <button
                className="btn-ghost"
                style={{ color: '#2563eb', borderColor: '#2563eb' }}
                onClick={() => setOpenReconcile(true)}
              >
                <i className="fas fa-balance-scale" /> Reconcile
              </button>
            </>
          )}
        </div>
      </div>

      {/* DATE AND TIME FILTERS */}
      <div className="staff-filters" style={{ flexWrap: 'wrap', alignItems: 'center' }}>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: '#6b85a0' }}>From:</span>
          <input type="date" value={filters.fromDate} onChange={e => setFilters({ ...filters, fromDate: e.target.value, uploadIds: null })} style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid #e2e8f0' }} />
          <input type="time" value={filters.fromTime} onChange={e => setFilters({ ...filters, fromTime: e.target.value, uploadIds: null })} style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid #e2e8f0' }} />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: '#6b85a0' }}>To:</span>
          <input type="date" value={filters.toDate} onChange={e => setFilters({ ...filters, toDate: e.target.value, uploadIds: null })} style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid #e2e8f0' }} />
          <input type="time" value={filters.toTime} onChange={e => setFilters({ ...filters, toTime: e.target.value, uploadIds: null })} style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid #e2e8f0' }} />
        </div>

        <button className="btn-ghost btn-sm" onClick={setToActiveShift} style={{ background: filters.uploadIds ? '#10b981' : '#d1fae5', color: filters.uploadIds ? '#fff' : '#065f46' }}>
          <i className="fas fa-clock" /> Current Shift
        </button>

        <button className="btn-ghost btn-sm" onClick={() => setFilters({ fromDate: today, toDate: today, fromTime: '', toTime: '', uploadIds: null })}>
          Today
        </button>

        <button className="btn-ghost btn-sm" onClick={loadAll}><i className="fas fa-sync" /></button>
      </div>

      <div className="dashboard-grid">
        <Stat label="Total Liters Sold" value={`${stats.totalLiters.toLocaleString()} L`} sub="From sales quantity" />
        <Stat label="Total Sales" value={`UGX ${stats.totalSalesAmt.toLocaleString()}`} sub="Amb vs Att below" />
        <Stat label="Total Top-ups" value={`UGX ${stats.totalTopupAmt.toLocaleString()}`} sub="Top-up amount" />
        <Stat label="Top-ups ≥100k" value={`${stats.bigTopups}`} sub="Qualifying top-ups" />
      </div>

      {/* CLEAN TABS */}
      <div className="staff-filters" style={{ borderBottom: '1px solid #e2e8f0', paddingBottom: 0, marginBottom: 20, gap: 4 }}>
        <button className={`btn-ghost btn-sm ${tab === 'overview' ? 'active' : ''}`} style={{ borderRadius: '10px 10px 0 0', borderBottom: tab === 'overview' ? '2px solid #0b1a2e' : '2px solid transparent', fontWeight: 600 }} onClick={() => setTab('overview')}>Daily Chart</button>
        <button className={`btn-ghost btn-sm ${tab === 'staff' ? 'active' : ''}`} style={{ borderRadius: '10px 10px 0 0', borderBottom: tab === 'staff' ? '2px solid #0b1a2e' : '2px solid transparent', fontWeight: 600 }} onClick={() => setTab('staff')}>By Staff</button>
        <button className={`btn-ghost btn-sm ${tab === 'app-users' ? 'active' : ''}`} style={{ borderRadius: '10px 10px 0 0', borderBottom: tab === 'app-users' ? '2px solid #0b1a2e' : '2px solid transparent', fontWeight: 600 }} onClick={() => setTab('app-users')}>App Users (Claim)</button>
        {!isCompanyPhone && (
          <button className={`btn-ghost btn-sm ${tab === 'uploads' ? 'active' : ''}`} style={{ borderRadius: '10px 10px 0 0', borderBottom: tab === 'uploads' ? '2px solid #0b1a2e' : '2px solid transparent', fontWeight: 600 }} onClick={() => setTab('uploads')}>Uploads</button>
        )}
      </div>

      {errorMsg && <div className="auth-err" style={{ margin: '0 32px 20px' }}>{errorMsg}</div>}

      {firstLoad && loading ? (
        <div className="drops-empty">Loading…</div>
      ) : tab === 'overview' ? (
        <div style={{ padding: '0 32px 32px' }}>
          <div className="dashboard-grid" style={{ padding: 0, marginBottom: 24 }}>
            <div className="stat-card" style={{ borderLeft: '4px solid #10b981' }}>
              <div className="stat-title">Ambassador Sales</div>
              <div className="stat-value">UGX {stats.ambassadorSales.toLocaleString()}</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #3b82f6' }}>
              <div className="stat-title">Attendant Sales</div>
              <div className="stat-value">UGX {stats.attendantSales.toLocaleString()}</div>
            </div>
          </div>

          <div className="card" style={{ padding: 24 }}>
            <h3 style={{ marginBottom: 24 }}>Top 5 Staff Performance (Sales vs Top-ups)</h3>

            {chartData.length === 0 ? (
              <div className="drops-empty">No data for this range.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
                {chartData.map(s => (
                  <div key={s.name}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8, fontSize: 13, fontWeight: 600 }}>
                      <span>{s.name}</span>
                      <span style={{ color: '#6b85a0' }}>Sales: UGX {s.sales.toLocaleString()}</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <div style={{ width: '100%', background: '#e2e8f0', height: 12, borderRadius: 6, overflow: 'hidden' }}>
                          <div style={{ width: `${s.salesPct}%`, background: '#3b82f6', height: '100%', borderRadius: 6 }} />
                        </div>
                        <span style={{ fontSize: 11, color: '#6b85a0', width: 80, textAlign: 'right' }}>Sales</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <div style={{ width: '100%', background: '#e2e8f0', height: 12, borderRadius: 6, overflow: 'hidden' }}>
                          <div style={{ width: `${s.topupsPct}%`, background: '#10b981', height: '100%', borderRadius: 6 }} />
                        </div>
                        <span style={{ fontSize: 11, color: '#6b85a0', width: 80, textAlign: 'right' }}>Top-ups</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

      ) : tab === 'staff' ? (
        <div className="drops-table-wrap">
          <table className="drops-table">
            <thead>
              <tr>
                <th>Staff</th>
                <th>Sales Amount</th>
                <th>Liters</th>
                <th>Top-ups</th>
                <th>Difference</th>
                <th>Cards Worked</th>
              </tr>
            </thead>
            <tbody>
              {staffPerformance.map(s => (
                <tr key={s.name}>
                  <td><strong>{s.name}</strong></td>
                  <td>UGX {s.salesAmt.toLocaleString()}</td>
                  <td>{s.liters.toLocaleString()} L</td>
                  <td>UGX {s.topupAmt.toLocaleString()}</td>
                  <td style={{ color: s.difference < 0 ? '#dc2626' : '#10b981', fontWeight: 700 }}>
                    UGX {s.difference.toLocaleString()}
                  </td>
                  <td>{s.cardsCount}</td>
                </tr>
              ))}
              {staffPerformance.length === 0 && (
                <tr><td colSpan="6" style={{ textAlign: 'center', padding: 20 }}>No staff activity in this range</td></tr>
              )}
            </tbody>
          </table>
        </div>
      ) : tab === 'app-users' ? (
        <AppUsersTable
          appUsers={appUsers}
          staffCodes={staffCodes}
          profile={profile}
          onClaimed={handleAppUserChanged}
          canDownload={canDownload}
          canReassign={canReassign}
        />
      ) : (
        <div className="drops-table-wrap">
          <table className="drops-table">
            <thead>
              <tr>
                <th>Uploaded</th>
                <th>Type</th>
                <th>File</th>
                <th>Rows</th>
                <th>Range</th>
              </tr>
            </thead>
            <tbody>
              {uploads.map(u => (
                <tr key={u.id}>
                  <td>{new Date(u.uploaded_at).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
                  <td><span className={`pill ${u.file_type === 'sales' ? 'blue' : 'green'}`}>{u.file_type}</span></td>
                  <td>{u.file_name || '—'}</td>
                  <td>{u.row_count}</td>
                  <td>{u.date_from && u.date_to ? `${u.date_from} → ${u.date_to}` : '—'}</td>
                </tr>
              ))}
              {uploads.length === 0 && (
                <tr><td colSpan="5" style={{ textAlign: 'center', padding: 20 }}>No uploads yet</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {openUpload && (
        <UploadModal
          profile={profile}
          fileType={openUpload}
          onClose={() => setOpenUpload(null)}
          onSaved={async (dateFrom, dateTo) => {
            setOpenUpload(null)
            if (dateFrom && dateTo) {
              setFilters({
                fromDate: dateFrom,
                toDate: dateTo,
                fromTime: '',
                toTime: '',
                uploadIds: null
              })
            }
            await loadAll()
          }}
        />
      )}

      {openReconcile && (
        <ReconcileModal
          profile={profile}
          onClose={() => setOpenReconcile(false)}
          onSaved={async () => { setOpenReconcile(false); await loadAll() }}
        />
      )}
    </div>
  )
}

/* ============================================================
   APP USERS TABLE
   ============================================================ */
function AppUsersTable({ appUsers, staffCodes, profile, onClaimed, canDownload, canReassign }) {
  const [openClaim, setOpenClaim] = useState(null)
  const [openReassign, setOpenReassign] = useState(null)
  const [openUnassign, setOpenUnassign] = useState(null)
  const [view, setView] = useState('grouped')

  const grouped = useMemo(() => {
    const map = {}
    appUsers.forEach(u => {
      const key = u.claimed_by || 'unclaimed'
      if (!map[key]) {
        const codeObj = u.claimed_by ? staffCodes[u.claimed_by] : null
        map[key] = {
          id: key,
          name: codeObj ? `${codeObj.name} (${codeObj.code})` : 'Unclaimed',
          color: codeObj?.color || '#64748B',
          total: 0,
          count: 0,
          rows: []
        }
      }
      map[key].total += Number(u.amount || 0)
      map[key].count++
      map[key].rows.push(u)
    })
    return Object.values(map).sort((a, b) => b.total - a.total)
  }, [appUsers, staffCodes])

  function download() {
    const rows = appUsers.map(u => [
      u.txn_id, u.customer_name, u.card_number, u.amount,
      u.claimed_by ? staffCodes[u.claimed_by]?.name || 'Claimed' : 'Unclaimed'
    ])
    const csv = 'Txn ID,Customer,Card,Amount,Status\n' + rows.map(r => r.join(',')).join('\n')
    const blob = new Blob([csv], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a'); a.href = url; a.download = 'app-users.csv'; a.click()
  }

  return (
    <>
      <div className="staff-filters" style={{ paddingTop: 0 }}>
        <button className={`btn-ghost btn-sm ${view === 'grouped' ? 'active' : ''}`} onClick={() => setView('grouped')}>By Attendant</button>
        <button className={`btn-ghost btn-sm ${view === 'all' ? 'active' : ''}`} onClick={() => setView('all')}>All Transactions</button>

        <div style={{ flex: 1 }}></div>

        {canDownload && (
          <button className="btn-ghost btn-sm" onClick={download}><i className="fas fa-download" /> Download CSV</button>
        )}
      </div>

      {view === 'grouped' ? (
        <div className="drops-table-wrap">
          <table className="drops-table">
            <thead>
              <tr>
                <th>Attendant</th>
                <th>Transactions</th>
                <th>Total Claimed</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {grouped.map(g => (
                <tr key={g.id}>
                  <td>
                    <span style={{
                      display: 'inline-block', width: 10, height: 10, borderRadius: '50%',
                      background: g.color, marginRight: 8
                    }} />
                    <strong style={{ color: g.id === 'unclaimed' ? '#dc2626' : '#0b1a2e' }}>{g.name}</strong>
                  </td>
                  <td>{g.count} txns</td>
                  <td><strong>UGX {g.total.toLocaleString()}</strong></td>
                  <td>
                    <button className="btn-tiny" onClick={() => setView('all')}>View</button>
                  </td>
                </tr>
              ))}
              {grouped.length === 0 && (
                <tr><td colSpan="4" style={{ textAlign: 'center', padding: 20 }}>No App Users found</td></tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="drops-table-wrap">
          <table className="drops-table">
            <thead>
              <tr>
                <th>Txn ID</th>
                <th>Customer</th>
                <th>Card Number</th>
                <th>Amount</th>
                <th>Claimed By</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {appUsers.map(u => {
                const isClaimed = !!u.claimed_by
                const codeObj = isClaimed ? staffCodes[u.claimed_by] : null

                return (
                  <tr key={u.txn_id}>
                    <td><span className="code-pill">{u.txn_id}</span></td>
                    <td>{u.customer_name}</td>
                    <td>{u.card_number}</td>
                    <td><strong>UGX {Number(u.amount || 0).toLocaleString()}</strong></td>
                    <td>
                      {isClaimed ? (
                        <span style={{ color: codeObj?.color || '#000', fontWeight: 700 }}>
                          {codeObj?.name || 'Staff'} ({codeObj?.code || '—'})
                        </span>
                      ) : (
                        <span className="pill amber">Unclaimed</span>
                      )}
                    </td>
                    <td>
                      {!isClaimed && (
                        <button className="btn-tiny success" onClick={() => setOpenClaim(u)}>
                          <i className="fas fa-hand-paper" /> Claim
                        </button>
                      )}
                      {canReassign && isClaimed && (
                        <>
                          <button
                            className="btn-tiny"
                            onClick={() => setOpenReassign(u)}
                            title="Reassign"
                          >
                            <i className="fas fa-user-edit" />
                          </button>
                          <button
                            className="btn-tiny"
                            style={{ marginLeft: 6, background: '#fef3c7', color: '#92400e', border: '1px solid #fcd34d' }}
                            onClick={() => setOpenUnassign(u)}
                            title="Unassign"
                          >
                            <i className="fas fa-user-minus" />
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                )
              })}
              {appUsers.length === 0 && (
                <tr><td colSpan="6" style={{ textAlign: 'center', padding: 20 }}>No App Users found</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {openClaim && (
        <ClaimAppUserModal
          appUser={openClaim}
          profile={profile}
          onClose={() => setOpenClaim(null)}
          onSaved={async (patch) => {
            setOpenClaim(null)
            onClaimed(patch)
          }}
        />
      )}

      {openReassign && (
        <ReassignAppUserModal
          appUser={openReassign}
          profile={profile}
          staffCodes={staffCodes}
          onClose={() => setOpenReassign(null)}
          onSaved={async (patch) => {
            setOpenReassign(null)
            onClaimed(patch)
          }}
        />
      )}

      {openUnassign && (
        <UnassignAppUserModal
          appUser={openUnassign}
          profile={profile}
          staffCodes={staffCodes}
          onClose={() => setOpenUnassign(null)}
          onSaved={async (patch) => {
            setOpenUnassign(null)
            onClaimed(patch)
          }}
        />
      )}
    </>
  )
}

function ClaimAppUserModal({ appUser, profile, onClose, onSaved }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function claim() {
    if (!code.trim()) { setErr('Enter your 2-digit code'); return }
    setBusy(true); setErr('')

    const { data: sc } = await supabase
      .from('staff_codes')
      .select('user_id')
      .eq('station_id', profile.user.station_id)
      .eq('code', code.trim())
      .maybeSingle()

    if (!sc) { setErr('Invalid code'); setBusy(false); return }

    if (appUser.is_fallback) {
      await supabase.from('app_users').insert({
        station_id: profile.user.station_id,
        txn_id: appUser.txn_id,
        card_number: appUser.card_number,
        customer_name: appUser.customer_name,
        amount: appUser.amount,
        txn_at: appUser.txn_at
      }).select()
    }

    const nowIso = new Date().toISOString()
    const { error } = await supabase.from('app_users').update({
      claimed_by: sc.user_id,
      claimed_at: nowIso,
      staff_code: code.trim()
    }).eq('txn_id', appUser.txn_id).is('claimed_by', null)

    setBusy(false)
    if (error) { setErr(error.message); return }

    // Optimistic patch — caller updates state immediately, then reloads
    onSaved({
      txn_id: appUser.txn_id,
      claimed_by: sc.user_id,
      staff_code: code.trim(),
      claimed_at: nowIso
    })
  }

  return (
    <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal">
        <h3>Claim App User</h3>
        <div className="modal-sub">{appUser.customer_name} · UGX {Number(appUser.amount || 0).toLocaleString()}</div>
        <label>Your Code</label>
        <input
          type="text"
          maxLength={2}
          value={code}
          onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 2))}
          autoFocus
        />
        {err && <div className="auth-err">{err}</div>}
        <div className="modal-actions">
          <button className="btn-ghost-full" onClick={onClose}>Cancel</button>
          <button className="btn-primary-full" onClick={claim} disabled={busy || code.length !== 2}>
            {busy ? 'Claiming…' : 'Claim'}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ============================================================
   REASSIGN APP USER MODAL
   ============================================================ */
function ReassignAppUserModal({ appUser, profile, staffCodes, onClose, onSaved }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function save() {
    if (!code.trim()) { setErr('Enter a 2-digit code'); return }
    setBusy(true); setErr('')

    const { data: sc } = await supabase
      .from('staff_codes')
      .select('user_id')
      .eq('station_id', profile.user.station_id)
      .eq('code', code.trim())
      .maybeSingle()

    if (!sc) { setErr('Invalid staff code for this station'); setBusy(false); return }

    const nowIso = new Date().toISOString()
    const { error } = await supabase.from('app_users').update({
      claimed_by: sc.user_id,
      claimed_at: nowIso,
      staff_code: code.trim()
    }).eq('txn_id', appUser.txn_id)

    setBusy(false)
    if (error) { setErr(error.message); return }

    onSaved({
      txn_id: appUser.txn_id,
      claimed_by: sc.user_id,
      staff_code: code.trim(),
      claimed_at: nowIso
    })
  }

  return (
    <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal">
        <h3>Reassign App User</h3>
        <div className="modal-sub">
          {appUser.txn_id} · {appUser.customer_name} · UGX {Number(appUser.amount || 0).toLocaleString()}
        </div>
        <div className="field-hint" style={{ marginBottom: 12 }}>
          <i className="fas fa-info-circle" /> Currently claimed by{' '}
          <strong>{staffCodes[appUser.claimed_by]?.name || 'unknown'}</strong>.
        </div>
        <label>New attendant code</label>
        <input
          type="text" inputMode="numeric" maxLength={2}
          value={code}
          onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 2))}
          placeholder="01" autoFocus
        />
        {err && <div className="auth-err">{err}</div>}
        <div className="modal-actions">
          <button className="btn-ghost-full" onClick={onClose}>Cancel</button>
          <button className="btn-primary-full" onClick={save} disabled={busy || code.length !== 2}>
            {busy ? 'Saving…' : 'Reassign'}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ============================================================
   UNASSIGN APP USER MODAL
   ============================================================ */
function UnassignAppUserModal({ appUser, profile, staffCodes, onClose, onSaved }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function confirm() {
    setBusy(true); setErr('')
    const { error } = await supabase.from('app_users').update({
      claimed_by: null,
      claimed_at: null,
      staff_code: null
    }).eq('txn_id', appUser.txn_id)

    setBusy(false)
    if (error) { setErr(error.message); return }

    onSaved({
      txn_id: appUser.txn_id,
      claimed_by: null,
      staff_code: null,
      claimed_at: null
    })
  }

  return (
    <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal">
        <h3>Unassign App User</h3>
        <div className="modal-sub">
          {appUser.txn_id} · {appUser.customer_name} · UGX {Number(appUser.amount || 0).toLocaleString()}
        </div>
        <div className="field-hint" style={{ marginBottom: 12 }}>
          <i className="fas fa-info-circle" /> Currently claimed by{' '}
          <strong>{staffCodes[appUser.claimed_by]?.name || 'unknown'}</strong>.
          Unassigning will return it to <strong>Unclaimed</strong> so any attendant can claim it again.
        </div>
        {err && <div className="auth-err">{err}</div>}
        <div className="modal-actions">
          <button className="btn-ghost-full" onClick={onClose}>Cancel</button>
          <button
            className="btn-primary-full"
            onClick={confirm}
            disabled={busy}
            style={{ background: '#d97706' }}
          >
            {busy ? 'Unassigning…' : 'Unassign'}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ============================================================
   UPLOAD MODAL
   ============================================================ */
function UploadModal({ profile, fileType, onClose, onSaved }) {
  const user = profile.user
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [preview, setPreview] = useState(null)
  const [file, setFile] = useState(null)
  const [replaceExisting, setReplaceExisting] = useState(true)

  async function handleFile(f) {
    if (!f) return
    setErr(''); setFile(f)
    try {
      let text = await f.text()
      text = text.replace(/^\uFEFF/, '')
      text = text.replace(/"/g, '')

      const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0)

      if (lines.length < 2) { setErr('File is empty or has no data rows'); return }

      const dataRows = lines.slice(1).map(line => line.split(','))

      const parsed = dataRows.map(r => {
        if (fileType === 'sales') {
          return {
            txn_id: String(r[0] || '').trim(),
            txn_at: parseDate(r[1]),
            customer_name: String(r[3] || '').trim(),
            card_number: String(r[4] || '').trim(),
            product_code: String(r[5] || '').trim(),
            product: String(r[6] || '').trim(),
            quantity: num(r[7]),
            original_price: num(r[8]),
            discounted_price: num(r[9]),
            discount: num(r[10]),
            original_amount: num(r[11]),
            discounted_amount: num(r[12]),
            payment_method: String(r[13] || '').trim(),
            points: num(r[14]),
            transaction_type: String(r[15] || '').trim(),
            staff_name: String(r[16] || '').trim(),
            narrative: String(r[17] || '').trim(),
          }
        } else {
          return {
            txn_id: String(r[0] || '').trim(),
            txn_at: parseDate(r[1]),
            customer_name: String(r[3] || '').trim(),
            card_number: String(r[4] || '').trim(),
            top_up_amount: num(r[5]),
            prev_balance: num(r[6]),
            new_balance: num(r[7]),
            prev_points: num(r[8]),
            new_points: num(r[9]),
            transaction_type: String(r[10] || '').trim(),
            staff_name: String(r[11] || '').trim(),
            narrative: String(r[12] || '').trim(),
          }
        }
      }).filter(r => r.txn_at && r.txn_id)

      if (parsed.length === 0) {
        setErr('No valid rows — could not parse dates or IDs. Check columns.')
        return
      }
      setPreview({ rows: parsed, totalRaw: dataRows.length, sample: parsed.slice(0, 5) })
    } catch (e) {
      console.error(e)
      setErr('Could not parse file: ' + (e.message || 'unknown'))
    }
  }

  function num(v) {
    if (v == null || v === '') return 0
    const n = Number(String(v).replace(/,/g, '').trim())
    return isNaN(n) ? 0 : n
  }

  function parseDate(v) {
    if (v == null || v === '') return null
    const s = String(v).trim()

    const matchYMD = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/)
    if (matchYMD) {
      const [, y, mo, d, h, mi, sec] = matchYMD
      const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h || 0), Number(mi || 0), Number(sec || 0)))
      if (!isNaN(dt.getTime())) return dt.toISOString()
    }

    const matchDMY = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/)
    if (matchDMY) {
      let [, p1, p2, y, h, mi, sec] = matchDMY
      p1 = Number(p1); p2 = Number(p2); y = Number(y)
      if (y < 100) y += 2000

      let d, mo
      if (p1 > 12) { d = p1; mo = p2; }
      else if (p2 > 12) { mo = p1; d = p2; }
      else { d = p1; mo = p2; }

      const dt = new Date(Date.UTC(y, mo - 1, d, Number(h || 0), Number(mi || 0), Number(sec || 0)))
      if (!isNaN(dt.getTime())) return dt.toISOString()
    }

    const iso = new Date(s)
    if (!isNaN(iso.getTime())) return iso.toISOString()
    return null
  }

  async function save() {
    if (!preview || preview.rows.length === 0) { setErr('No valid rows'); return }
    setBusy(true); setErr('')
    try {
      const rows = preview.rows
      const dates = rows.map(r => r.txn_at).sort()
      const dateFrom = dates[0]?.slice(0, 10)
      const dateTo = dates[dates.length - 1]?.slice(0, 10)

      const { data: up, error: uErr } = await supabase
        .from('card_uploads')
        .insert({
          station_id: user.station_id,
          file_type: fileType,
          file_name: file?.name || 'unknown',
          uploaded_by: user.id,
          date_from: dateFrom,
          date_to: dateTo,
          row_count: rows.length,
        })
        .select('id')
        .single()
      if (uErr) throw uErr

      if (replaceExisting && dateFrom && dateTo) {
        const { data: old } = await supabase
          .from('card_uploads')
          .select('id')
          .eq('station_id', user.station_id)
          .eq('file_type', fileType)
          .eq('date_from', dateFrom)
          .eq('date_to', dateTo)
          .neq('id', up.id)
        if (old?.length) {
          await supabase.from('card_uploads').delete().in('id', old.map(o => o.id))
        }
      }

      const table = fileType === 'sales' ? 'card_sales' : 'card_topups'

      for (let i = 0; i < rows.length; i += 200) {
        const batch = rows.slice(i, i + 200).map(r => ({ ...r, upload_id: up.id, station_id: user.station_id }))

        const { error: bErr } = await supabase.from(table).insert(batch)

        if (bErr && bErr.message.includes('top_up_amount')) {
          const fallbackBatch = batch.map(r => {
            const copy = { ...r }
            copy.amount = copy.top_up_amount
            delete copy.top_up_amount
            return copy
          })
          const { error: bErr2 } = await supabase.from(table).insert(fallbackBatch)
          if (bErr2) throw bErr2
        } else if (bErr) {
          throw bErr
        }
      }

      if (fileType === 'sales') {
        const appUserRows = rows
          .filter(r => String(r.staff_name).replace(/\s+/g, '').toLowerCase().includes('appuser'))
          .map(r => ({
            station_id: user.station_id,
            txn_id: r.txn_id,
            card_number: r.card_number,
            customer_name: r.customer_name,
            amount: r.original_amount,
            txn_at: r.txn_at
          }))

        if (appUserRows.length > 0) {
          await supabase.from('app_users').upsert(appUserRows, { onConflict: 'txn_id' })
        }
      }

      onSaved(dateFrom, dateTo)
    } catch (e) {
      console.error(e)
      setErr(e.message || 'Save failed')
      setBusy(false)
    }
  }

  return (
    <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal modal-wide">
        <h3>{fileType === 'sales' ? 'Upload Sales Report' : 'Upload Top-up Entries'}</h3>
        <div className="modal-sub">CSV or Excel</div>

        <label>File</label>
        <input type="file" accept=".csv,.xlsx,.xls" onChange={e => handleFile(e.target.files?.[0])} />

        <label className="check-row" style={{ marginTop: 12 }}>
          <input type="checkbox" checked={replaceExisting} onChange={e => setReplaceExisting(e.target.checked)} />
          <span>Replace any existing file for the same date range</span>
        </label>

        {preview && (
          <>
            <div className="section-title" style={{ padding: '20px 0 10px' }}>
              Preview · {preview.rows.length} of {preview.totalRaw} rows
            </div>
            <div className="import-preview">
              {preview.sample.map((r, i) => (
                <div key={i} className="preview-head" style={{ gridTemplateColumns: 'repeat(7, 1fr)', fontSize: 11 }}>
                  <div className="cell">{r.txn_id}</div>
                  <div className="cell">{String(r.txn_at).slice(0, 10)}</div>
                  <div className="cell">{r.customer_name}</div>
                  <div className="cell">{r.card_number}</div>
                  <div className="cell">{r.product || ''}</div>
                  <div className="cell">{r.quantity || r.top_up_amount}</div>
                  <div className="cell">{r.staff_name}</div>
                </div>
              ))}
            </div>
          </>
        )}

        {err && <div className="auth-err">{err}</div>}

        <div className="modal-actions">
          <button className="btn-ghost-full" onClick={onClose}>Cancel</button>
          <button className="btn-primary-full" onClick={save} disabled={busy || !preview}>
            {busy ? 'Saving…' : preview ? `Save ${preview.rows.length} rows` : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ============================================================
   RECONCILE MODAL
   ============================================================ */
function ReconcileModal({ profile, onClose, onSaved }) {
  const user = profile.user
  const [fileType, setFileType] = useState('sales')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [result, setResult] = useState(null)
  const [preview, setPreview] = useState(null)
  const [file, setFile] = useState(null)

  async function handleFile(f) {
    if (!f) return
    setErr(''); setFile(f); setResult(null)
    try {
      let text = await f.text()
      text = text.replace(/^\uFEFF/, '')
      text = text.replace(/"/g, '')

      const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0)

      if (lines.length < 2) { setErr('File is empty or has no data rows'); return }

      const dataRows = lines.slice(1).map(line => line.split(','))

      const parsed = dataRows.map(r => {
        if (fileType === 'sales') {
          return {
            txn_id: String(r[0] || '').trim(), txn_at: parseDate(r[1]),
            customer_name: String(r[3] || '').trim(), card_number: String(r[4] || '').trim(),
            product_code: String(r[5] || '').trim(), product: String(r[6] || '').trim(),
            quantity: num(r[7]), original_price: num(r[8]), discounted_price: num(r[9]),
            discount: num(r[10]), original_amount: num(r[11]), discounted_amount: num(r[12]),
            payment_method: String(r[13] || '').trim(), points: num(r[14]),
            transaction_type: String(r[15] || '').trim(), staff_name: String(r[16] || '').trim(),
            narrative: String(r[17] || '').trim(),
          }
        } else {
          return {
            txn_id: String(r[0] || '').trim(), txn_at: parseDate(r[1]),
            customer_name: String(r[3] || '').trim(), card_number: String(r[4] || '').trim(),
            top_up_amount: num(r[5]), prev_balance: num(r[6]), new_balance: num(r[7]),
            prev_points: num(r[8]), new_points: num(r[9]),
            transaction_type: String(r[10] || '').trim(), staff_name: String(r[11] || '').trim(),
            narrative: String(r[12] || '').trim(),
          }
        }
      }).filter(r => r.txn_at && r.txn_id)

      if (parsed.length === 0) { setErr('No valid rows found in file.'); return }
      setPreview(parsed)
    } catch (e) {
      console.error(e)
      setErr('Could not parse file: ' + e.message)
    }
  }

  async function runReconcile() {
    if (!preview || preview.length === 0) return
    setBusy(true); setErr(''); setResult(null)

    try {
      const table = fileType === 'sales' ? 'card_sales' : 'card_topups'
      const txnIds = preview.map(r => r.txn_id)

      const { data: existing, error: fetchErr } = await supabase
        .from(table)
        .select('txn_id')
        .eq('station_id', user.station_id)
        .in('txn_id', txnIds)

      if (fetchErr) throw fetchErr

      const existingSet = new Set((existing || []).map(e => e.txn_id))
      const toInsert = preview.filter(r => !existingSet.has(r.txn_id))
      let insertedCount = 0

      if (toInsert.length > 0) {
        const dates = toInsert.map(r => r.txn_at).sort()
        const dateFrom = dates[0]?.slice(0, 10)
        const dateTo = dates[dates.length - 1]?.slice(0, 10)

        const { data: up, error: uErr } = await supabase
          .from('card_uploads')
          .insert({
            station_id: user.station_id,
            file_type: fileType,
            file_name: file?.name || 'reconciled_file',
            uploaded_by: user.id,
            date_from: dateFrom,
            date_to: dateTo,
            row_count: toInsert.length,
          })
          .select('id')
          .single()

        if (uErr) throw uErr

        const insertRows = toInsert.map(r => ({
          ...r,
          station_id: user.station_id,
          upload_id: up.id,
          updated_at: new Date().toISOString()
        }))

        for (let i = 0; i < insertRows.length; i += 200) {
          const batch = insertRows.slice(i, i + 200)
          const { error } = await supabase.from(table).insert(batch)
          if (error) throw error
          insertedCount += batch.length
        }

        if (fileType === 'sales' && insertedCount > 0) {
          const appUserRows = toInsert
            .filter(r => String(r.staff_name).replace(/\s+/g, '').toLowerCase().includes('appuser'))
            .map(r => ({
              station_id: user.station_id,
              txn_id: r.txn_id,
              card_number: r.card_number,
              customer_name: r.customer_name,
              amount: r.original_amount,
              txn_at: r.txn_at
            }))

          if (appUserRows.length > 0) {
            await supabase.from('app_users').upsert(appUserRows, { onConflict: 'txn_id' })
          }
        }
      }

      setResult({
        total: preview.length,
        inserted: insertedCount,
        skipped: preview.length - insertedCount
      })
      setPreview(null)
    } catch (e) {
      console.error(e)
      setErr(e.message || 'Reconciliation failed')
    }
    setBusy(false)
  }

  function num(v) {
    if (v == null || v === '') return 0
    const n = Number(String(v).replace(/,/g, '').trim())
    return isNaN(n) ? 0 : n
  }

  function parseDate(v) {
    if (v == null || v === '') return null
    const s = String(v).trim()

    const matchYMD = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/)
    if (matchYMD) {
      const [, y, mo, d, h, mi, sec] = matchYMD
      const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h || 0), Number(mi || 0), Number(sec || 0)))
      if (!isNaN(dt.getTime())) return dt.toISOString()
    }

    const matchDMY = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/)
    if (matchDMY) {
      let [, p1, p2, y, h, mi, sec] = matchDMY
      p1 = Number(p1); p2 = Number(p2); y = Number(y); if (y < 100) y += 2000

      let d, mo
      if (p1 > 12) { d = p1; mo = p2; }
      else if (p2 > 12) { mo = p1; d = p2; }
      else { d = p1; mo = p2; }

      const dt = new Date(Date.UTC(y, mo - 1, d, Number(h || 0), Number(mi || 0), Number(sec || 0)))
      if (!isNaN(dt.getTime())) return dt.toISOString()
    }

    const iso = new Date(s)
    if (!isNaN(iso.getTime())) return iso.toISOString()
    return null
  }

  return (
    <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal modal-wide">
        <h3>Reconcile Fuel Cards</h3>
        <div className="modal-sub">
          Upload a file to find missing records. This only adds new rows, it does not overwrite existing ones.
        </div>

        <label>Data Type</label>
        <select value={fileType} onChange={e => { setFileType(e.target.value); setPreview(null); setResult(null) }} disabled={busy || !!result}>
          <option value="sales">Sales Report</option>
          <option value="topups">Top-up Report</option>
        </select>

        <label>File</label>
        <input type="file" accept=".csv,.xlsx,.xls" onChange={e => handleFile(e.target.files?.[0])} disabled={busy || !!result} />

        {preview && !result && (
          <div className="field-hint" style={{ marginTop: 12, background: '#eff6ff', color: '#1e40af' }}>
            <i className="fas fa-info-circle" /> Ready to compare {preview.length} rows.
          </div>
        )}

        {result && (
          <div style={{ marginTop: 20 }}>
            <div className="section-title">Reconciliation Result</div>
            <div className="result-row">
              <span className="lbl">Rows in file</span>
              <span className="val">{result.total}</span>
            </div>
            <div className="result-row">
              <span className="lbl" style={{ color: '#10b981' }}>New records inserted</span>
              <span className="val">{result.inserted}</span>
            </div>
            <div className="result-row">
              <span className="lbl" style={{ color: '#8ba0b9' }}>Already existed (skipped)</span>
              <span className="val">{result.skipped}</span>
            </div>
          </div>
        )}

        {err && <div className="auth-err">{err}</div>}

        <div className="modal-actions">
          <button className="btn-ghost-full" onClick={result ? onSaved : onClose}>
            {result ? 'Done' : 'Cancel'}
          </button>
          {!result && (
            <button className="btn-primary-full" onClick={runReconcile} disabled={busy || !preview}>
              {busy ? 'Reconciling…' : 'Run Reconciliation'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function Stat({ label, value, sub }) {
  return (
    <div className="stat-card">
      <div className="stat-title">{label}</div>
      <div className="stat-value">{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  )
}
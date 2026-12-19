import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import ExcelJS from 'exceljs'
import { supabase } from '../supabase'
import { todayEAT, timeEAT, eatToISO, addDaysEAT } from '../lib/time'
import {
  parseStatementCsv,
  reconcileStatement,
  deleteReconciledBatch,
  getRecentReconciliations,
  deleteReconciliationRun
} from '../lib/reconcile'

const TWO_HOURS_MS = 2 * 60 * 60 * 1000

export default function Transactions({ profile }) {
  const user = profile.user
  const powers = profile.powers || {}
  const isManager = ['admin', 'manager'].includes(user.role)
  const isSupervisor = user.role === 'supervisor'
  const isCompanyPhone = user.role === 'company_phone'
  const isStaff = ['attendant', 'ambassador', 'company_phone'].includes(user.role)

  const canViewAll = isManager || isSupervisor || powers.view_transactions
  const canExport = isManager || isSupervisor || powers.export_transactions
  const canReassign = isManager || isSupervisor
  const canClaim = isStaff || isManager || isSupervisor
  const canReconcile = isManager || isSupervisor || powers.reconcile_transactions

  const [rows, setRows] = useState([])
  const [staffCodes, setStaffCodes] = useState({})
  const [myCode, setMyCode] = useState('')
  const [loading, setLoading] = useState(true)
  const [firstLoad, setFirstLoad] = useState(true)
  const [onShift, setOnShift] = useState(true)
  const [errorMsg, setErrorMsg] = useState('')
  const [live, setLive] = useState(false)
  const [lastSync, setLastSync] = useState(null)

  // Attendance State
  const [attendanceId, setAttendanceId] = useState(null)
  const [isClockedIn, setIsClockedIn] = useState(false)
  const [checkingAttendance, setCheckingAttendance] = useState(true)

  const [openReassign, setOpenReassign] = useState(null)
  const [openUnassign, setOpenUnassign] = useState(null)
  const [openClaim, setOpenClaim] = useState(null)
  const [openReconcile, setOpenReconcile] = useState(false)
  const [openManageImports, setOpenManageImports] = useState(false)

  const [filter, setFilter] = useState({
    from: todayEAT(),
    to: todayEAT(),
    timeFrom: '',
    timeTo: '',
    provider: 'all',
    attendant: 'all',
    status: 'all',
    search: '',
  })

  // Debounced filter — prevents a query on every keystroke
  const [debouncedFilter, setDebouncedFilter] = useState(filter)
  useEffect(() => {
    const t = setTimeout(() => setDebouncedFilter(filter), 400)
    return () => clearTimeout(t)
  }, [filter])

  const loadSeq = useRef(0)

  // Check Attendance Status
  useEffect(() => {
    async function checkAttendance() {
      setCheckingAttendance(true)
      const today = new Date().toISOString().slice(0, 10)

      const { data } = await supabase
        .from('attendance')
        .select('id, clock_in_at')
        .eq('user_id', user.id)
        .is('clock_out_at', null)
        .gte('clock_in_at', today + 'T00:00:00')
        .order('clock_in_at', { ascending: false })
        .limit(1)

      if (data && data.length > 0) {
        setAttendanceId(data[0].id)
        setIsClockedIn(true)
      } else {
        setAttendanceId(null)
        setIsClockedIn(false)
      }
      setCheckingAttendance(false)
    }
    checkAttendance()
  }, [user.id])

  async function loadStaffCodes() {
    try {
      const { data: codes } = await supabase
        .from('staff_codes')
        .select('user_id, code, color')
        .eq('station_id', user.station_id)

      const { data: users } = await supabase
        .from('users')
        .select('id, name, role')
        .eq('station_id', user.station_id)

      const userMap = {}
      ;(users || []).forEach(u => { userMap[u.id] = u })

      const map = {}
      ;(codes || []).forEach(sc => {
        map[sc.user_id] = {
          code: sc.code,
          color: sc.color,
          name: userMap[sc.user_id]?.name || '—',
        }
      })
      setStaffCodes(map)
      setMyCode(map[user.id]?.code || '')
    } catch (e) {
      console.error('loadStaffCodes:', e)
    }
  }

  const loadTransactions = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    setErrorMsg('')

    try {
      if (!canViewAll) {
        const { data: on } = await supabase.rpc('am_i_on_shift')
        if (!on) {
          if (seq === loadSeq.current) {
            setRows([])
            setOnShift(false)
            setLoading(false)
          }
          return
        }
      }
      setOnShift(true)

      const tf = debouncedFilter.timeFrom
      const tt = debouncedFilter.timeTo
      const fromDate = debouncedFilter.from
      const toDate = debouncedFilter.to

      let windowStartISO, windowEndISO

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

      let q = supabase
        .from('transactions')
        .select('*')
        .eq('station_id', user.station_id)
        .gte('received_at', windowStartISO)
        .lte('received_at', windowEndISO)
        .order('received_at', { ascending: false })
        .limit(2000)

      if (!canViewAll) {
        q = q.or(`claimed_by.eq.${user.id},claimed_by.is.null`)
      }

      const { data, error } = await q
      if (error) throw error

      let result = data || []

      if (debouncedFilter.provider !== 'all') {
        result = result.filter(t => t.provider === debouncedFilter.provider)
      }
      if (debouncedFilter.attendant !== 'all') {
        result = result.filter(t => t.claimed_by === debouncedFilter.attendant)
      }
      if (debouncedFilter.status !== 'all') {
        result = result.filter(t => t.status === debouncedFilter.status)
      }

      if (debouncedFilter.search) {
        const s = debouncedFilter.search.toLowerCase()
        result = result.filter(t =>
          String(t.txn_id).toLowerCase().includes(s) ||
          String(t.amount).includes(s) ||
          (t.customer_name || '').toLowerCase().includes(s)
        )
      }

      if (seq === loadSeq.current) {
        setRows(result)
        setLastSync(new Date())
      }
    } catch (e) {
      console.error('Load transactions error:', e)
      if (seq === loadSeq.current) setErrorMsg(e.message || 'Could not load transactions')
    }
    if (seq === loadSeq.current) {
      setLoading(false)
      setFirstLoad(false)
    }
  }, [debouncedFilter, canViewAll, user.id, user.station_id])

  useEffect(() => { loadStaffCodes() }, [user.station_id])
  useEffect(() => { loadTransactions() }, [loadTransactions])

  // ============================================================
  // REALTIME: live updates for transactions + attendance
  // ============================================================
  useEffect(() => {
    if (!user.station_id) return

    let reloadTimer = null
    const scheduleReload = () => {
      if (reloadTimer) clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => { loadTransactions() }, 250)
    }

    const channel = supabase
      .channel(`live-txns-${user.station_id}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'transactions',
          filter: `station_id=eq.${user.station_id}`,
        },
        (payload) => {
          setRows(prev => {
            if (!prev.length) return prev
            if (payload.eventType === 'UPDATE') {
              const next = payload.new
              return prev.map(r =>
                r.id === next.id ? { ...r, ...next } : r
              )
            }
            if (payload.eventType === 'INSERT') {
              return prev.some(r => r.id === payload.new.id)
                ? prev
                : [payload.new, ...prev]
            }
            if (payload.eventType === 'DELETE') {
              return prev.filter(r => r.id !== payload.old.id)
            }
            return prev
          })
          scheduleReload()
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'attendance',
          filter: `user_id=eq.${user.id}`,
        },
        () => {
          ;(async () => {
            const today = new Date().toISOString().slice(0, 10)
            const { data } = await supabase
              .from('attendance')
              .select('id, clock_in_at')
              .eq('user_id', user.id)
              .is('clock_out_at', null)
              .gte('clock_in_at', today + 'T00:00:00')
              .order('clock_in_at', { ascending: false })
              .limit(1)
            if (data && data.length > 0) {
              setAttendanceId(data[0].id)
              setIsClockedIn(true)
            } else {
              setAttendanceId(null)
              setIsClockedIn(false)
            }
          })()
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          setLive(true)
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          setLive(false)
        }
      })

    return () => {
      if (reloadTimer) clearTimeout(reloadTimer)
      supabase.removeChannel(channel)
      setLive(false)
    }
  }, [user.station_id, user.id, loadTransactions])

  const stats = useMemo(() => {
    const total = rows.reduce((s, r) => s + Number(r.amount || 0), 0)
    const claimed = rows.filter(r => r.status === 'claimed').length
    const unclaimed = rows.filter(
      r => r.status === 'unclaimed' ||
           r.status === 'supervisor_notified' ||
           r.status === 'pending_claim'
    ).length
    return { total, claimed, unclaimed, count: rows.length }
  }, [rows])

  const byAttendant = useMemo(() => {
    const map = {}
    rows.forEach(r => {
      if (!r.claimed_by) return
      if (!map[r.claimed_by]) {
        const sc = staffCodes[r.claimed_by]
        map[r.claimed_by] = {
          user_id: r.claimed_by,
          name: sc?.name || '—',
          code: sc?.code || '—',
          color: sc?.color || '#64748B',
          total: 0,
          count: 0,
        }
      }
      map[r.claimed_by].total += Number(r.amount || 0)
      map[r.claimed_by].count++
    })
    return Object.values(map).sort((a, b) => b.total - a.total)
  }, [rows, staffCodes])

  const best = byAttendant[0] || null

  async function exportExcel(provider) {
    const list = rows.filter(r => r.provider === provider)
    if (list.length === 0) {
      alert('No ' + provider + ' transactions in this range')
      return
    }

    const wb = new ExcelJS.Workbook()
    wb.creator = 'TEXOL Legacy'
    wb.created = new Date()

    const sheet = wb.addWorksheet(
      provider === 'airtel' ? 'Airtel Money' : 'MTN MoMo',
      { views: [{ state: 'frozen', ySplit: 1 }] }
    )

    sheet.columns = [
      { key: 'time', width: 12 },
      { key: 'txn', width: 20 },
      { key: 'amount', width: 14 },
      { key: 'claimedBy', width: 24 },
      { key: 'name', width: 22 },
      { key: 'total', width: 16 },
      { key: 'spacer', width: 3 },
      { key: 'sumName', width: 24 },
      { key: 'sumTotal', width: 16 },
    ]

    const header = sheet.getRow(1)
    header.getCell('A').value = 'TIME'
    header.getCell('B').value = 'TXN ID'
    header.getCell('C').value = 'AMOUNT'
    header.getCell('D').value = 'CLAIMED BY'
    header.getCell('E').value = 'NAME'
    header.getCell('F').value = 'TOTAL'
    for (let i = 1; i <= 6; i++) {
      const c = header.getCell(i)
      c.font = { bold: true, color: { argb: 'FFFFFFFF' } }
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B1A2E' } }
      c.alignment = { vertical: 'middle', horizontal: 'center' }
    }
    header.height = 22

    // Data rows: A=time, B=txn, C=amount, D=claimed_by name, E=customer_name
    list.slice().reverse().forEach((r, i) => {
      const row = sheet.getRow(i + 2)

      row.getCell(1).value = timeEAT(r.received_at)

      row.getCell(2).value = String(r.txn_id)
      row.getCell(2).numFmt = '@'

      row.getCell(3).value = Number(r.amount || 0)
      row.getCell(3).numFmt = '#,##0'
      row.getCell(3).alignment = { horizontal: 'right' }

      const sc = r.claimed_by ? staffCodes[r.claimed_by] : null
      const colorHex = sc?.color ? sc.color.replace('#', '').toUpperCase() : null
      if (colorHex) {
        row.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + colorHex } }
      }

      // D: claimant name (who claimed it)
      if (sc) {
        row.getCell(4).value = `${sc.name} (${sc.code})`
        row.getCell(4).font = { bold: true }
      } else {
        row.getCell(4).value = r.status === 'unclaimed' ? 'UNCLAIMED' : '—'
        row.getCell(4).font = { italic: true, color: { argb: 'FF94A3B8' } }
      }

      // E: customer / statement name
      row.getCell(5).value = r.customer_name || r.customer_phone || ''
    })

    // Summary block moved to columns H/I so it never overwrites D/E data rows
    byAttendant.forEach((a, idx) => {
      const row = sheet.getRow(2 + idx)
      row.getCell(8).value = a.name
      row.getCell(8).font = { bold: true, color: { argb: 'FFFFFFFF' } }
      const colorHex = a.color.replace('#', '').toUpperCase()
      row.getCell(8).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + colorHex } }
      row.getCell(9).value = a.total
      row.getCell(9).numFmt = '#,##0'
      row.getCell(9).font = { bold: true }
      row.getCell(9).alignment = { horizontal: 'right' }
    })

    const totalRow = list.length + 2
    sheet.getRow(totalRow).getCell(2).value = 'TOTAL'
    sheet.getRow(totalRow).getCell(2).font = { bold: true }
    sheet.getRow(totalRow).getCell(3).value = list.reduce((s, r) => s + Number(r.amount || 0), 0)
    sheet.getRow(totalRow).getCell(3).numFmt = '#,##0'
    sheet.getRow(totalRow).getCell(3).font = { bold: true }
    sheet.getRow(totalRow).getCell(3).border = { top: { style: 'thin' } }

    const buf = await wb.xlsx.writeBuffer()
    const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `transactions-${provider}-${filter.from}_to_${filter.to}.xlsx`
    a.click()
    URL.revokeObjectURL(url)
  }

  const attendants = Object.entries(staffCodes)
    .map(([id, v]) => ({ id, name: v.name, code: v.code, color: v.color }))
    .sort((a, b) => a.name.localeCompare(b.name))

  if (!user) return <div className="drops-empty">Loading…</div>
  if (firstLoad && loading) return <div className="drops-empty">Loading…</div>

  if (!onShift) {
    return (
      <div className="txns-screen">
        <div className="drops-empty">
          <i className="fas fa-clock" />
          <h4>You are not on shift</h4>
          <p>Transactions are only visible to staff currently on shift.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="txns-screen">
      <div className="txns-head">
        <div>
          <h3>
            Transactions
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
            {stats.count} txn · UGX {stats.total.toLocaleString()} · {stats.claimed} claimed · {stats.unclaimed} unclaimed
            {lastSync && (
              <span style={{ marginLeft: 8, color: '#94a3b8' }}>
                · synced {lastSync.toLocaleTimeString('en-GB', { hour12: false })}
              </span>
            )}
          </div>
        </div>
        <div className="txns-actions">
          {canReconcile && (
            <>
              <button className="btn-ghost" onClick={() => setOpenManageImports(true)}>
                <i className="fas fa-history" /> Recent Imports
              </button>
              <button className="btn-ghost" onClick={() => setOpenReconcile(true)}>
                <i className="fas fa-balance-scale" /> Reconcile
              </button>
            </>
          )}
          {canExport ? (
            <>
              <button className="btn-ghost" onClick={() => exportExcel('airtel')}>
                <i className="fas fa-file-excel" style={{ color: '#dc2626' }} /> Download Airtel
              </button>
              <button className="btn-primary" onClick={() => exportExcel('mtn')}>
                <i className="fas fa-file-excel" style={{ color: '#f59e0b' }} /> Download MTN
              </button>
            </>
          ) : (
            <div className="field-hint" style={{ padding: '10px 14px', background: '#fef3c7', color: '#92400e' }}>
              <i className="fas fa-lock" /> Ask a supervisor to grant you the "Export transactions" power
            </div>
          )}
        </div>
      </div>

      {/* NOT CLOCKED IN WARNING BANNER */}
      {!checkingAttendance && !isClockedIn && isStaff && (
        <div style={{ margin: '0 32px 16px', padding: '12px 16px', background: '#fee2e2', border: '1px solid #fca5a5', borderRadius: 8, color: '#991b1b', display: 'flex', alignItems: 'center', gap: 12 }}>
          <i className="fas fa-exclamation-triangle" style={{ fontSize: 20 }} />
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>You are not clocked in</div>
            <div style={{ fontSize: 13 }}>You must clock in on the Attendance page before you can claim any transactions.</div>
          </div>
        </div>
      )}

      <div className="staff-filters">
        <label style={{ alignSelf: 'center', fontSize: 13, color: '#6b85a0', fontWeight: 600 }}>From</label>
        <input type="date" value={filter.from} onChange={e => setFilter(f => ({ ...f, from: e.target.value }))} />
        <label style={{ alignSelf: 'center', fontSize: 13, color: '#6b85a0', fontWeight: 600 }}>To</label>
        <input type="date" value={filter.to} onChange={e => setFilter(f => ({ ...f, to: e.target.value }))} />
        <label style={{ alignSelf: 'center', fontSize: 13, color: '#6b85a0', fontWeight: 600 }}>Time</label>
        <input type="time" value={filter.timeFrom} onChange={e => setFilter(f => ({ ...f, timeFrom: e.target.value }))} />
        <input type="time" value={filter.timeTo} onChange={e => setFilter(f => ({ ...f, timeTo: e.target.value }))} />
        <select value={filter.provider} onChange={e => setFilter(f => ({ ...f, provider: e.target.value }))}>
          <option value="all">All providers</option>
          <option value="airtel">Airtel Money</option>
          <option value="mtn">MTN MoMo</option>
        </select>
        {canViewAll && (
          <select value={filter.attendant} onChange={e => setFilter(f => ({ ...f, attendant: e.target.value }))}>
            <option value="all">All attendants</option>
            {attendants.map(a => (
              <option key={a.id} value={a.id}>{a.code} · {a.name}</option>
            ))}
          </select>
        )}
        <select value={filter.status} onChange={e => setFilter(f => ({ ...f, status: e.target.value }))}>
          <option value="all">All statuses</option>
          <option value="claimed">Claimed</option>
          <option value="unclaimed">Unclaimed</option>
          <option value="pending_claim">Pending claim</option>
          <option value="supervisor_notified">Supervisor notified</option>
        </select>
        <input
          placeholder="Search txn id or amount"
          value={filter.search}
          onChange={e => setFilter(f => ({ ...f, search: e.target.value }))}
        />
        <button className="btn-ghost btn-sm" onClick={() => setFilter({
          from: todayEAT(),
          to: todayEAT(),
          timeFrom: '',
          timeTo: '',
          provider: 'all',
          attendant: 'all',
          status: 'all',
          search: '',
        })}>Today</button>
      </div>

      {errorMsg && <div className="auth-err" style={{ margin: '0 32px 20px' }}>{errorMsg}</div>}

      {best && (
        <div className="best-card">
          <div className="best-label">🏆 Best attendant</div>
          <div className="best-name" style={{ color: best.color }}>{best.name}</div>
          <div className="best-meta">{best.count} transactions · UGX {best.total.toLocaleString()}</div>
        </div>
      )}

      {rows.length === 0 ? (
        <div className="drops-empty">
          <i className="fas fa-receipt" />
          <h4>No transactions</h4>
          <p>Adjust filters or check that SMS forwarder is running.</p>
        </div>
      ) : (
        <div className="drops-table-wrap">
          <table className="drops-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Txn ID</th>
                <th>Amount</th>
                <th>Provider</th>
                <th>From</th>
                <th>Claimed by</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 500).map(r => {
                const sc = r.claimed_by ? staffCodes[r.claimed_by] : null
                const timeStr = timeEAT(r.received_at)
                const isUnclaimed =
                  !r.claimed_by ||
                  r.status === 'unclaimed' ||
                  r.status === 'supervisor_notified' ||
                  r.status === 'pending_claim'
                const isClaimedByMe = r.claimed_by === user.id

                return (
                  <tr key={r.id}>
                    <td>{timeStr}</td>
                    <td><span className="code-pill" style={{ fontSize: 11 }}>{r.txn_id}</span></td>
                    <td
                      style={sc?.color ? {
                        background: sc.color + '33',
                        borderLeft: `4px solid ${sc.color}`,
                        fontWeight: 700,
                      } : { fontWeight: 700 }}
                    >
                      UGX {Number(r.amount).toLocaleString()}
                    </td>
                    <td>
                      <span className={`pill ${r.provider === 'airtel' ? 'red' : 'amber'}`}>{r.provider}</span>
                    </td>
                    <td>{r.customer_name || r.customer_phone || '—'}</td>
                    <td>
                      {sc ? (
                        <>
                          <span style={{
                            display: 'inline-block', width: 10, height: 10,
                            borderRadius: '50%', background: sc.color,
                            marginRight: 8, verticalAlign: 'middle',
                          }} />
                          {sc.name} <span style={{ color: '#8ba0b9', fontSize: 12 }}>({sc.code})</span>
                        </>
                      ) : '—'}
                    </td>
                    <td>
                      <span className={`pill ${
                        r.status === 'claimed' ? 'green' :
                        r.status === 'pending_claim' ? 'purple' :
                        r.status === 'unclaimed' ? 'amber' : 'red'
                      }`}>{r.status}</span>
                    </td>
                    <td>
                      {canClaim && isUnclaimed && !isClaimedByMe && (
                        <button
                          className="btn-tiny success"
                          onClick={() => {
                            if (!isClockedIn) {
                              alert("You must CLOCK IN before you can claim transactions. Please go to the Attendance page.")
                              return
                            }
                            setOpenClaim(r)
                          }}
                          style={!isClockedIn ? { opacity: 0.5, cursor: 'not-allowed' } : {}}
                        >
                          <i className="fas fa-hand-paper" /> Claim
                        </button>
                      )}
                      {canReassign && r.status === 'claimed' && (
                        <>
                          <button
                            className="btn-tiny"
                            onClick={() => setOpenReassign(r)}
                            title="Reassign"
                          >
                            <i className="fas fa-user-edit" />
                          </button>
                          <button
                            className="btn-tiny"
                            style={{ marginLeft: 6, background: '#fef3c7', color: '#92400e', border: '1px solid #fcd34d' }}
                            onClick={() => setOpenUnassign(r)}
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
            </tbody>
          </table>
          {rows.length > 500 && (
            <div style={{ padding: 14, textAlign: 'center', color: '#6b85a0', fontSize: 13 }}>
              Showing first 500 of {rows.length}. Use filters to narrow down or export to see all.
            </div>
          )}
        </div>
      )}

      {openReassign && (
        <ReassignModal
          transaction={openReassign}
          staffCodes={staffCodes}
          onClose={() => setOpenReassign(null)}
          onSaved={async () => { setOpenReassign(null); await loadTransactions() }}
        />
      )}

      {openUnassign && (
        <UnassignModal
          transaction={openUnassign}
          staffCodes={staffCodes}
          onClose={() => setOpenUnassign(null)}
          onSaved={async () => { setOpenUnassign(null); await loadTransactions() }}
        />
      )}

      {openClaim && (
        <ClaimModal
          transaction={openClaim}
          myCode={myCode}
          attendanceId={attendanceId}
          onClose={() => setOpenClaim(null)}
          onSaved={async () => { setOpenClaim(null); await loadTransactions() }}
        />
      )}

      {openReconcile && (
        <ReconcileModal
          profile={profile}
          onClose={() => setOpenReconcile(false)}
          onDone={async () => { setOpenReconcile(false); await loadTransactions() }}
        />
      )}

      {openManageImports && (
        <ManageImportsModal
          stationId={user.station_id}
          onClose={() => setOpenManageImports(false)}
          onDeleted={async () => {
            await loadTransactions()
          }}
        />
      )}
    </div>
  )
}

/* ============================================================
   REASSIGN MODAL
   ============================================================ */
function ReassignModal({ transaction, staffCodes, onClose, onSaved }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function save() {
    if (!code.trim()) { setErr('Enter a 2-digit code'); return }
    setBusy(true); setErr('')
    const { data, error } = await supabase.rpc('claim_transaction', {
      p_txn_id: transaction.txn_id,
      p_code: code.trim(),
      // No attendance id for reassign — the RPC role-check handles managers
    })
    setBusy(false)
    if (error) { setErr(error.message); return }
    if (!data?.ok) { setErr(data?.error || 'Could not reassign'); return }
    onSaved()
  }

  return (
    <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal">
        <h3>Reassign transaction</h3>
        <div className="modal-sub">
          {transaction.txn_id} · UGX {Number(transaction.amount).toLocaleString()}
        </div>
        <div className="field-hint" style={{ marginBottom: 12 }}>
          <i className="fas fa-info-circle" /> Currently claimed by{' '}
          <strong>{staffCodes[transaction.claimed_by]?.name || 'unknown'}</strong>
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
   UNASSIGN MODAL
   ============================================================ */
function UnassignModal({ transaction, staffCodes, onClose, onSaved }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function confirm() {
    setBusy(true); setErr('')
    const { data, error } = await supabase.rpc('unassign_transaction', {
      p_txn_id: transaction.txn_id,
    })
    setBusy(false)
    if (error) { setErr(error.message); return }
    if (!data?.ok) { setErr(data?.error || 'Could not unassign'); return }
    onSaved()
  }

  return (
    <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal">
        <h3>Unassign transaction</h3>
        <div className="modal-sub">
          {transaction.txn_id} · UGX {Number(transaction.amount).toLocaleString()}
        </div>
        <div className="field-hint" style={{ marginBottom: 12 }}>
          <i className="fas fa-info-circle" /> Currently claimed by{' '}
          <strong>{staffCodes[transaction.claimed_by]?.name || 'unknown'}</strong>.
          Unassigning will return it to <strong>pending_claim</strong> so any attendant can claim it again.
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
   CLAIM MODAL
   ============================================================ */
function ClaimModal({ transaction, myCode, attendanceId, onClose, onSaved }) {
  const [code, setCode] = useState(myCode || '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function save() {
    if (!code.trim()) { setErr('Enter your 2-digit code'); return }
    setBusy(true); setErr('')

    const { data, error } = await supabase.rpc('claim_transaction', {
      p_txn_id: transaction.txn_id,
      p_code: code.trim(),
      p_attendance_id: attendanceId
    })

    setBusy(false)
    if (error) { setErr(error.message); return }
    if (!data?.ok) { setErr(data?.error || 'Could not claim'); return }
    onSaved()
  }

  return (
    <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal">
        <h3>Claim transaction</h3>
        <div className="modal-sub">
          {transaction.txn_id} · UGX {Number(transaction.amount).toLocaleString()}
        </div>
        <div className="field-hint" style={{ marginBottom: 12 }}>
          <i className="fas fa-info-circle" /> Type your 2-digit code to claim this transaction.
        </div>
        <label>Your code</label>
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
            {busy ? 'Claiming…' : 'Claim'}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ============================================================
   RECONCILE MODAL
   ============================================================ */
function ReconcileModal({ profile, onClose, onDone }) {
  const user = profile.user
  const [provider, setProvider] = useState('mtn')
  const [file, setFile] = useState(null)
  const [preview, setPreview] = useState([])
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [err, setErr] = useState('')
  const [result, setResult] = useState(null)

  // Shifted window matching the +3h inserted rows (used for undo)
  const [timeWindow, setTimeWindow] = useState({ min: null, max: null })

  async function handleFile(f) {
    if (!f) return
    setFile(f); setErr(''); setResult(null)
    try {
      const text = await f.text()
      const rows = parseStatementCsv(text)
      setPreview(rows)

      if (rows.length === 0) {
        setErr('No valid rows found in file')
      } else {
        const shifted = rows
          .map(r => new Date(new Date(r.received_at).getTime() + TWO_HOURS_MS).toISOString())
          .sort()
        setTimeWindow({ min: shifted[0], max: shifted[shifted.length - 1] })
      }
    } catch (e) {
      setErr(e.message || 'Could not read file')
    }
  }

  async function run() {
    if (preview.length === 0) { setErr('No rows to reconcile'); return }
    setBusy(true); setErr(''); setResult(null)
    try {
      const summary = await reconcileStatement({
        stationId: user.station_id,
        provider,
        userId: user.id,
        rows: preview,
        fileName: file?.name || null,
      })
      setResult(summary)
      if (summary.time_window_min && summary.time_window_max) {
        setTimeWindow({ min: summary.time_window_min, max: summary.time_window_max })
      }
    } catch (e) {
      setErr(e.message || 'Reconciliation failed')
    }
    setBusy(false)
  }

  async function undoUpload() {
    if (!window.confirm(`Are you sure you want to delete this upload? This will remove the ${provider.toUpperCase()} pending transactions inserted from this file.`)) {
      return
    }

    setDeleting(true); setErr('')
    try {
      await deleteReconciledBatch({
        stationId: user.station_id,
        provider: provider,
        userId: user.id,
        minTime: timeWindow.min,
        maxTime: timeWindow.max,
      })

      alert("Upload successfully deleted.")
      onDone()
    } catch (e) {
      setErr(e.message || 'Failed to delete batch')
      setDeleting(false)
    }
  }

  return (
    <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal modal-wide">
        <h3>Reconcile Statement</h3>
        <div className="modal-sub">
          Upload an MTN or Airtel statement. Missing transactions will be inserted as
          <strong> pending_claim</strong>.
        </div>

        <label>Provider</label>
        <select value={provider} onChange={e => setProvider(e.target.value)} disabled={!!result || deleting}>
          <option value="mtn">MTN MoMo</option>
          <option value="airtel">Airtel Money</option>
        </select>

        <label>Statement file (.csv)</label>
        <input
          type="file"
          accept=".csv,.txt"
          onChange={e => handleFile(e.target.files?.[0])}
          disabled={!!result || deleting}
        />

        {preview.length > 0 && !result && (
          <>
            <div className="section-title" style={{ padding: '16px 0 8px' }}>
              Preview · {preview.length} rows
            </div>
            <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid #e2e8f0', borderRadius: 10 }}>
              <table className="drops-table" style={{ fontSize: 12 }}>
                <thead>
                  <tr><th>Txn ID</th><th>Amount</th><th>Time (EAT)</th></tr>
                </thead>
                <tbody>
                  {preview.slice(0, 50).map((r, i) => (
                    <tr key={i}>
                      <td><span className="code-pill" style={{ fontSize: 11 }}>{r.txn_id}</span></td>
                      <td>UGX {Number(r.amount).toLocaleString()}</td>
                      <td>
                        {new Date(r.received_at).toLocaleString('en-GB', {
                          timeZone: 'Africa/Kampala', hour12: false,
                        })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.length > 50 && (
              <div style={{ fontSize: 12, color: '#8ba0b9', paddingTop: 6 }}>
                Showing first 50 of {preview.length}
              </div>
            )}
          </>
        )}

        {result && (
          <div style={{ marginTop: 18 }}>
            <div className="section-title" style={{ paddingBottom: 10 }}>Reconciliation result</div>
            <div className="result-row">
              <span className="lbl">Statement rows</span>
              <span className="val">{result.total_rows}</span>
            </div>
            <div className="result-row">
              <span className="lbl">Already in portal (matched)</span>
              <span className="val" style={{ color: '#10b981' }}>{result.matched_count}</span>
            </div>
            <div className="result-row">
              <span className="lbl">Inserted as pending_claim</span>
              <span className="val" style={{ color: '#2563eb' }}>+{result.inserted_count}</span>
            </div>
            <div className="result-row">
              <span className="lbl">Portal-only (not in statement)</span>
              <span className="val" style={{ color: '#f59e0b' }}>{result.portal_only_count}</span>
            </div>
            {result.insertError && (
              <div className="auth-err" style={{ marginTop: 12 }}>
                Insert error: {result.insertError}
              </div>
            )}

            {result.inserted_count > 0 && (
              <div style={{ marginTop: 16, padding: 12, background: '#fef2f2', borderRadius: 8, border: '1px solid #fecaca' }}>
                <div style={{ fontSize: 13, color: '#991b1b', marginBottom: 10 }}>
                  <i className="fas fa-exclamation-triangle" /> Uploaded the wrong file or provider?
                </div>
                <button
                  className="btn-ghost-full"
                  onClick={undoUpload}
                  disabled={deleting}
                  style={{ background: '#fff', color: '#dc2626', borderColor: '#fca5a5', width: '100%' }}
                >
                  {deleting ? <i className="fas fa-spinner fa-spin" /> : <><i className="fas fa-trash" /> Delete Recent Upload ({result.inserted_count} txns)</>}
                </button>
              </div>
            )}
          </div>
        )}

        {err && <div className="auth-err" style={{ marginTop: 12 }}>{err}</div>}

        <div className="modal-actions">
          <button className="btn-ghost-full" onClick={onClose} disabled={deleting}>
            {result ? 'Close' : 'Cancel'}
          </button>
          {!result && (
            <button
              className="btn-primary-full"
              onClick={run}
              disabled={busy || preview.length === 0}
            >
              {busy ? 'Reconciling…' : `Reconcile ${preview.length} rows`}
            </button>
          )}
          {result && (
            <button className="btn-primary-full" onClick={onDone} disabled={deleting}>
              <i className="fas fa-check" /> Done
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/* ============================================================
   MANAGE IMPORTS MODAL
   ============================================================ */
function ManageImportsModal({ stationId, onClose, onDeleted }) {
  const [runs, setRuns] = useState([])
  const [loading, setLoading] = useState(true)
  const [deletingId, setDeletingId] = useState(null)
  const [err, setErr] = useState('')

  async function loadRuns() {
    setLoading(true)
    try {
      const data = await getRecentReconciliations(stationId)
      setRuns(data)
    } catch (e) {
      setErr(e.message || 'Failed to load imports')
    }
    setLoading(false)
  }

  useEffect(() => {
    loadRuns()
  }, [stationId])

  async function handleDelete(run) {
    const confirmMsg = `Are you sure you want to delete this ${run.provider.toUpperCase()} upload?\n\nFile: ${run.file_name || 'Unknown'}\nRows: ${run.total_rows}\nDate: ${new Date(run.created_at).toLocaleString()}\n\nThis will delete the ${run.inserted_count} pending transactions generated by this upload.`

    if (!window.confirm(confirmMsg)) return

    setDeletingId(run.id)
    setErr('')

    try {
      await deleteReconciliationRun(run.id, stationId)
      await loadRuns()
      onDeleted()
    } catch (e) {
      setErr(e.message || 'Failed to delete run')
    }
    setDeletingId(null)
  }

  return (
    <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal modal-wide">
        <h3>Recent Reconciliations</h3>
        <div className="modal-sub">
          Manage and undo previous statement uploads. Deleting a run will remove the unclaimed transactions it generated.
        </div>

        {err && <div className="auth-err" style={{ marginBottom: 12 }}>{err}</div>}

        {loading ? (
          <div style={{ textAlign: 'center', padding: 20, color: '#64748b' }}>
            <i className="fas fa-spinner fa-spin" /> Loading imports…
          </div>
        ) : runs.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 20, color: '#64748b' }}>
            No recent imports found.
          </div>
        ) : (
          <div style={{ maxHeight: 400, overflowY: 'auto', border: '1px solid #e2e8f0', borderRadius: 8 }}>
            <table className="drops-table" style={{ fontSize: 13 }}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Provider</th>
                  <th>File</th>
                  <th>Inserted</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {runs.map(run => (
                  <tr key={run.id}>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {new Date(run.created_at).toLocaleDateString('en-GB')} <br/>
                      <span style={{ color: '#64748b', fontSize: 11 }}>{new Date(run.created_at).toLocaleTimeString('en-GB')}</span>
                    </td>
                    <td>
                      <span className={`pill ${run.provider === 'airtel' ? 'red' : 'amber'}`}>
                        {run.provider}
                      </span>
                    </td>
                    <td style={{ maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {run.file_name || '—'}
                    </td>
                    <td>{run.inserted_count}</td>
                    <td>
                      <button
                        className="btn-tiny"
                        style={{ background: '#fee2e2', color: '#dc2626', border: '1px solid #fca5a5' }}
                        onClick={() => handleDelete(run)}
                        disabled={deletingId === run.id}
                      >
                        {deletingId === run.id ? <i className="fas fa-spinner fa-spin" /> : <><i className="fas fa-trash" /> Delete</>}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="modal-actions" style={{ marginTop: 16 }}>
          <button className="btn-ghost-full" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
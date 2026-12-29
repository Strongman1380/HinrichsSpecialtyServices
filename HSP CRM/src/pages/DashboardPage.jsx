import { Columns3, GripVertical, List, RefreshCw } from "lucide-react";
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { adminRequest } from '../api';
import { money } from '../payment-utils';
import { useChicagoDate } from '../records';
export default function DashboardPage() {
  const [data, setData] = useState(null), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  const [queueState, setQueueState] = useState({});
  const [list, setList] = useState(false);
  const [order, setOrder] = useState(["followups", "tasks", "capacity", "billing"]);
  const [drag, setDrag] = useState(null);
  const [target, setTarget] = useState(null);
  const [announcement, announce] = useState("");
  const today = useChicagoDate();
  useEffect(() => { let active = true; setError(''); setData(null); setQueueState({}); adminRequest('/api/summary', {}).then(d => { if (active) setData(d); }).catch(e => { if (active) setError(e.message); }); return () => { active = false; }; }, [retry, today]);
  async function loadQueue(queue) {
    const cursor = data.queuePages[queue].nextCursor, asOfDate = data.asOfDate;
    setQueueState(current => ({ ...current, [queue]: { loading: true } }));
    try {
      const result = await adminRequest('/api/summary', { queue, cursor, action: 'summary.queue', collection: queue, id: cursor });
      setData(current => {
        if (!current || current.asOfDate !== asOfDate || current.queuePages[queue].nextCursor !== cursor) return current;
        const rows = new Map(current[queue].map(row => [row.id, row]));
        result.page.rows.forEach(row => rows.set(row.id, row));
        return { ...current, [queue]: [...rows.values()], queuePages: { ...current.queuePages, [queue]: { hasMore: result.page.hasMore, nextCursor: result.page.nextCursor } } };
      });
      setQueueState(current => ({ ...current, [queue]: {} }));
    } catch (e) { setQueueState(current => ({ ...current, [queue]: { error: e.message } })); }
  }
  if (error) return <p role="alert">{error} <button onClick={() => setRetry(n => n + 1)}>Retry dashboard</button></p>;
  if (!data) return <p role="status">Loading dashboard…</p>;
  const { stats } = data;
  const totals = [
    ['Active clients', stats.activeClients, '/crm'],
    ['Outstanding', stats.unreconciled ? 'Reconciliation required' : money(stats.outstanding), '/invoices'],
    ['Received this month', money(stats.monthPaid), '/payments'],
  ];

  function move(key, position) {
    const next = order.filter(item => item !== key);
    next.splice(position, 0, key);
    setOrder(next);
    announce(`${lanes[key].title} moved to position ${position + 1} of ${order.length}.`);
  }

  return <div className="planner">
    <header>
      <div>
        <h1>Today’s workspace</h1>
        <p>{data.asOfDate} · Chicago time</p>
      </div>
      <button onClick={() => setRetry(n => n + 1)}><RefreshCw size={15}/> Refresh dashboard</button>
    </header>
    {stats.unreconciled > 0 && <p role="alert" className="workspace-notice">{stats.unreconciled} legacy invoices require verified balance reconciliation. The outstanding total is withheld until reconciliation is complete.</p>}
    <div className="desk-tools">
      <div role="group" aria-label="Workspace view">
        <button aria-pressed={!list} onClick={() => setList(false)}><Columns3 size={15}/> Board</button>
        <button aria-pressed={list} onClick={() => setList(true)}><List size={15}/> List</button>
      </div>
      <div className="desk-totals">
        {totals.map(([name,value,to]) => <Link to={to} key={name}>{name} <strong>{value}</strong></Link>)}
      </div>
    </div>
    <span className="sr-only" role="status">{announcement}</span>
    <div className={list ? 'queue-list' : 'queue-board'}>
      {order.map((key,index) => {
        const {title, queues} = lanes[key];
        return <div key={key} className="hide-panel" data-dragging={drag === key}
          data-target={target === key && drag !== key}
          onDragOver={event => {
            if (!drag) return;
            event.preventDefault();
            setTarget(key);
          }}
          onDrop={event => {
            if (!drag) return;
            event.preventDefault();
            move(drag,index);
            setDrag(null);
            setTarget(null);
          }}>
          <div className="lane-title">
            <h2>{title}</h2>
            <button draggable="true" aria-label={`Move ${title} ${index ? 'one position earlier' : 'to the end'}`}
              title="Drag to reorder or click to move earlier (first moves to end)"
              onDragStart={event => {
                event.dataTransfer.setData('text/plain',key);
                event.dataTransfer.effectAllowed = 'move';
                setDrag(key);
              }}
              onDragEnd={() => { setDrag(null); setTarget(null); }}
              onClick={() => move(key,index ? index - 1 : order.length - 1)}>
              <GripVertical size={18}/>
            </button>
          </div>
          {queues.map(queue => <Queue key={queue} queue={queue} data={data} state={queueState[queue]} load={loadQueue}/>)}
        </div>;
      })}
    </div>
    <footer>Received totals include archived payments and all pages, regardless of filters. Archiving never clears debt. Month and due dates use America/Chicago.</footer>
  </div>;
}

const lanes = {
  followups: {title:'Follow-ups due',queues:['followups']},
  tasks: {title:'Upcoming work',queues:['tasks']},
  capacity: {title:'Service hours',queues:['capacity']},
  billing: {title:'Billing',queues:['overdue','recentPayments']},
};

const definitions = {
  followups: ['Follow-ups due', c => [`${c.firstName || ''} ${c.lastName || ''}`.trim() || 'Client',c.followUpDate,`/clients/${c.id}`], 'No follow-ups due today.'],
  tasks: ['Upcoming work', t => [t.title,t.dueDate || 'No due date',t.contactId ? `/clients/${t.contactId}` : '/crm'], 'No upcoming tasks scheduled.'],
  capacity: ['Near included-hour limit', p => [p.contactName || p.contactId,`${p.remaining} minutes remaining`,`/clients/${p.contactId}`], 'No projects near the hour limit.'],
  overdue: ['Overdue invoices', i => [`${i.invoiceNumber || i.id}${i.archivedAt ? ' · archived' : ''}`,i.accountingVersion === 2 ? `${money(i.balanceDue)} due` : 'Balance needs reconciliation','/invoices'], 'No overdue invoices.'],
  recentPayments: ['Recent payments', p => [p.contactName || p.contactId || 'Unlinked payment',`${money(p.amount)} · ${p.paymentDate}`,'/payments'], 'No recent payments recorded.'],
};

function Queue({queue,data,state,load}) {
  const [title, describe, empty] = definitions[queue];
  return <section aria-label={title}>
    {lanes[queue]?.title !== title && <h3>{title}</h3>}
    {data[queue]?.length ? data[queue].map(row => {
      const [name,detail,to] = describe(row);
      return <Link className="desk-note" key={row.id} to={to}>
        <strong>{name}</strong><span>{detail}</span>
      </Link>;
    }) : <p>{empty}</p>}
    {state?.error && <p role="alert">{state.error}</p>}
    {data.queuePages?.[queue]?.hasMore && <button disabled={state?.loading} onClick={() => load(queue)}>
      {state?.loading ? 'Loading…' : `Load more ${title.toLowerCase()}`}
    </button>}
  </section>;
}

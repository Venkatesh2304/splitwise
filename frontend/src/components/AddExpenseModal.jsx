import React, { useState, useEffect } from 'react';
import { useUser } from '../context/UserContext';
import { api } from '../services/api';
import { X, Receipt, Calculator, Check, AlertCircle } from 'lucide-react';
import ItemsEditor, { blankItem } from './ItemsEditor';

const EDITABLE_SPLIT_TYPES = ['EQUAL', 'EXACT', 'PERCENTAGE', 'SHARES', 'ITEMS'];
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// The items stored on an expense, if it was split that way (and isn't a grocery order,
// which is re-split from its own screen)
function storedItems(expense) {
  try {
    const notes = JSON.parse(expense.notes || '');
    if (!notes || notes.platform || !Array.isArray(notes.items)) return null;
    return notes.items.map((item, index) => ({
      key: `stored-${index}`,
      name: item.name || '',
      price: String(item.price ?? ''),
      assigned: item.assigned_member_ids || [],
      shares: item.shares || {},
    }));
  } catch {
    return null;
  }
}
const userIdOf = (row) => (row.user && row.user.id) ?? row.user_id;

// The − / + either side of a share count
const stepperStyle = (disabled) => ({
  width: '26px', height: '26px', flexShrink: 0, borderRadius: 'var(--radius-sm)',
  border: '1px solid var(--border-color)', backgroundColor: 'rgba(15, 23, 42, 0.8)',
  color: disabled ? 'var(--text-dim)' : '#ffffff', fontSize: '1rem', lineHeight: 1,
  cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
});

// editingExpense: an existing manual expense to edit (null = add a new one)
export default function AddExpenseModal({ isOpen, onClose, groups, activeGroup, onExpenseAdded, editingExpense = null }) {
  const { activeUser } = useUser();

  const [selectedGroupId, setSelectedGroupId] = useState('');
  const [description, setDescription] = useState('');
  const [splitNote, setSplitNote] = useState('');
  const [amount, setAmount] = useState('');
  const [category, setCategory] = useState('FOOD');
  const [date, setDate] = useState(new Date().toISOString().split('T')[0]);
  const [paidById, setPaidById] = useState('');
  const [splitType, setSplitType] = useState('EQUAL'); // 'EQUAL' | 'EXACT' | 'PERCENTAGE' | 'SHARES' | 'ITEMS'
  
  // Custom split values: { [userId]: amountOrPercentage }
  const [customValues, setCustomValues] = useState({});
  const [selectedSplitMemberIds, setSelectedSplitMemberIds] = useState([]);
  // How many shares each person takes, when the expense is split that way: { [userId]: '2' }
  const [shareUnits, setShareUnits] = useState({});
  const [items, setItems] = useState([]);
  const [charges, setCharges] = useState('');
  // Several people can pay for one expense; the list stays hidden until it's needed
  const [manyPayers, setManyPayers] = useState(false);
  const [payerAmounts, setPayerAmounts] = useState({});   // userId -> typed amount

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  const currentGroup = groups.find(g => String(g.id) === String(selectedGroupId)) || activeGroup || (groups.length > 0 ? groups[0] : null);
  const groupMembers = currentGroup ? currentGroup.members || [] : [];
  const [includeInactive, setIncludeInactive] = useState(false);
  const inactiveMembers = groupMembers.filter(m => m.is_active === false);
  const hasInactiveMembers = inactiveMembers.length > 0;
  const effectiveMembers = includeInactive ? groupMembers : groupMembers.filter(m => m.is_active !== false);

  useEffect(() => {
    if (editingExpense) {
      setSelectedGroupId(String(editingExpense.group_id));
    } else if (activeGroup) {
      setSelectedGroupId(String(activeGroup.id));
    } else if (groups.length > 0 && !selectedGroupId) {
      setSelectedGroupId(String(groups[0].id));
    }
  }, [activeGroup, groups, editingExpense]);

  useEffect(() => {
    if (editingExpense) return; // filled from the expense instead (below)
    if (groupMembers.length > 0) {
      const activeMembers = includeInactive ? groupMembers : groupMembers.filter(m => m.is_active !== false);
      const targetIds = activeMembers.length > 0 ? activeMembers.map(m => m.id) : groupMembers.map(m => m.id);
      setSelectedSplitMemberIds(targetIds);

      // Default paidBy to activeUser if member, otherwise first member
      if (activeUser && targetIds.includes(activeUser.id)) {
        setPaidById(String(activeUser.id));
      } else if (targetIds.length > 0) {
        setPaidById(String(targetIds[0]));
      } else {
        setPaidById(String(groupMembers[0].id));
      }

      // Initialize default equal percentages / exacts
      const initialCustom = {};
      const equalPct = targetIds.length > 0 ? (100 / targetIds.length).toFixed(2) : '0.00';
      targetIds.forEach(id => {
        initialCustom[id] = equalPct;
      });
      setCustomValues(initialCustom);
    }
  }, [selectedGroupId, currentGroup, editingExpense, includeInactive]);

  // Opening the list starts from whoever the dropdown had, with the whole amount on them
  useEffect(() => {
    if (!manyPayers) return;
    setPayerAmounts(current => (
      Object.keys(current).length > 0
        ? current
        : (paidById ? { [paidById]: totalAmountNum > 0 ? String(totalAmountNum) : '' } : {})
    ));
  }, [manyPayers]);

  // Each time the modal opens: a blank form to add, or the expense's values to edit
  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setSplitNote(editingExpense?.split_note || '');
    if (!editingExpense) {
      setDescription('');
      setAmount('');
      setCategory('FOOD');
      setDate(new Date().toISOString().split('T')[0]);
      setSplitType('EQUAL');
      setItems([]);
      setCharges('');
      setShareUnits({});
      setIncludeInactive(false);
      setManyPayers(false);
      setPayerAmounts({});
      return;
    }

    const shares = editingExpense.shares || [];
    const payers = editingExpense.payers || [];
    const type = EDITABLE_SPLIT_TYPES.includes(editingExpense.split_type) ? editingExpense.split_type : 'EXACT';
    const memberIds = shares.map(userIdOf);

    setDescription(editingExpense.description || '');
    setAmount(String(parseFloat(editingExpense.amount)));
    setCategory(editingExpense.category || 'OTHER');
    setDate(editingExpense.date || new Date().toISOString().split('T')[0]);
    // More than one payer would otherwise collapse into the first one and be lost on save
    setManyPayers(payers.length > 1);
    setPayerAmounts(Object.fromEntries(payers.map(p => [userIdOf(p), String(parseFloat(p.amount_paid))])));
    setPaidById(payers.length > 0 ? String(userIdOf(payers[0])) : '');
    setSplitType(type);
    setSelectedSplitMemberIds(memberIds);

    const saved = type === 'ITEMS' ? storedItems(editingExpense) : null;
    setItems(saved || []);
    setCharges(saved
      ? String(round2(parseFloat(editingExpense.amount) - saved.reduce((sum, i) => sum + (parseFloat(i.price) || 0), 0)) || '')
      : '');

    const custom = {};
    shares.forEach(sh => {
      const uid = userIdOf(sh);
      if (type === 'EXACT') custom[uid] = String(parseFloat(sh.amount_owed));
      else if (type === 'PERCENTAGE') custom[uid] = String(sh.percentage);
      else custom[uid] = memberIds.length ? (100 / memberIds.length).toFixed(2) : '';
    });
    setCustomValues(custom);
    // A by-shares expense stores the ratio itself, so the steppers come back as they were
    setShareUnits(type === 'SHARES'
      ? Object.fromEntries(shares.map(sh => [userIdOf(sh), String(sh.share_units || 0)]))
      : {});
  }, [isOpen, editingExpense]);

  if (!isOpen) return null;

  const currencySymbol = currentGroup ? currentGroup.currency : '₹';
  const isItems = splitType === 'ITEMS';
  const isShares = splitType === 'SHARES';
  const itemsTotal = items.reduce((sum, item) => sum + (parseFloat(item.price) || 0), 0);
  const totalAmountNum = isItems ? round2(itemsTotal + (parseFloat(charges) || 0)) : (parseFloat(amount) || 0);
  const unassignedItems = items.filter(item => item.assigned.length === 0).length;

  const unitsOf = (id) => Math.max(0, parseFloat(shareUnits[id]) || 0);
  const totalUnits = round2(selectedSplitMemberIds.reduce((sum, id) => sum + unitsOf(id), 0));
  // Mirrors calculate_splits(SHARES) on the server — floor everyone to the paisa, then
  // hand the leftovers to whoever that shortchanged most — so this preview is what saves
  const sharePreview = {};
  if (isShares && totalUnits > 0) {
    const totalPaise = Math.round(totalAmountNum * 100);
    const exact = {};
    let given = 0;
    selectedSplitMemberIds.forEach(id => {
      exact[id] = (totalPaise * unitsOf(id)) / totalUnits;
      sharePreview[id] = Math.floor(exact[id]);
      given += sharePreview[id];
    });
    [...selectedSplitMemberIds]
      .sort((a, b) => (exact[b] - Math.floor(exact[b])) - (exact[a] - Math.floor(exact[a])))
      .slice(0, totalPaise - given)
      .forEach(id => { sharePreview[id] += 1; });
    selectedSplitMemberIds.forEach(id => { sharePreview[id] = sharePreview[id] / 100; });
  }

  const payerEntries = Object.entries(payerAmounts)
    .map(([uid, value]) => ({ userId: parseInt(uid, 10), amount: parseFloat(value) || 0 }))
    .filter(entry => entry.amount > 0);
  const paidSoFar = round2(payerEntries.reduce((sum, entry) => sum + entry.amount, 0));
  const missingFromPayers = round2(totalAmountNum - paidSoFar);
  // Whoever put in the most: the rounding lands on them, server-side too
  const primaryPayerId = manyPayers && payerEntries.length > 0
    ? payerEntries.reduce((top, entry) => (entry.amount > top.amount ? entry : top)).userId
    : parseInt(paidById, 10);

  let payerValidationMsg = null;
  if (manyPayers) {
    if (payerEntries.length === 0) {
      payerValidationMsg = 'Type what each person paid.';
    } else if (Math.abs(missingFromPayers) > 0.01 && totalAmountNum > 0) {
      payerValidationMsg = missingFromPayers > 0
        ? `${currencySymbol}${missingFromPayers.toFixed(2)} of ${currencySymbol}${totalAmountNum.toFixed(2)} still unaccounted for.`
        : `${currencySymbol}${Math.abs(missingFromPayers).toFixed(2)} more than the expense total.`;
    }
  }

  // Custom split validation status
  let splitValidationMsg = null;
  if (isItems) {
    if (items.length === 0) {
      splitValidationMsg = 'Add at least one item.';
    } else if (unassignedItems > 0) {
      splitValidationMsg = `${unassignedItems} item${unassignedItems > 1 ? 's have' : ' has'} nobody on it — tap the people who had it.`;
    }
  } else if (splitType === 'EXACT') {
    const exactSum = selectedSplitMemberIds.reduce((sum, id) => sum + (parseFloat(customValues[id]) || 0), 0);
    const diff = Math.abs(exactSum - totalAmountNum);
    if (diff > 0.01 && totalAmountNum > 0) {
      splitValidationMsg = `Exact shares sum to $${exactSum.toFixed(2)}, but total amount is $${totalAmountNum.toFixed(2)}. (${exactSum < totalAmountNum ? 'Short by $' + (totalAmountNum - exactSum).toFixed(2) : 'Over by $' + (exactSum - totalAmountNum).toFixed(2)})`;
    }
  } else if (splitType === 'PERCENTAGE') {
    const pctSum = selectedSplitMemberIds.reduce((sum, id) => sum + (parseFloat(customValues[id]) || 0), 0);
    const diff = Math.abs(pctSum - 100);
    if (diff > 0.01) {
      splitValidationMsg = `Percentages sum to ${pctSum.toFixed(2)}%, but must equal 100%.`;
    }
  } else if (isShares && totalUnits <= 0) {
    splitValidationMsg = 'Give at least one person a share of this expense.';
  }

  const toggleSplitMember = (id) => {
    if (selectedSplitMemberIds.includes(id)) {
      if (selectedSplitMemberIds.length === 1) return; // Must have at least 1
      setSelectedSplitMemberIds(selectedSplitMemberIds.filter(mId => mId !== id));
    } else {
      setSelectedSplitMemberIds([...selectedSplitMemberIds, id]);
      // Ticked back on with no shares, they'd quietly owe nothing
      if (unitsOf(id) <= 0) setShareUnits({ ...shareUnits, [id]: '1' });
    }
  };

  const stepShare = (userId, delta) => {
    setShareUnits({ ...shareUnits, [userId]: String(Math.max(0, round2(unitsOf(userId) + delta))) });
  };

  const handleCustomValueChange = (userId, val) => {
    setCustomValues({
      ...customValues,
      [userId]: val
    });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!description.trim()) {
      setError('Description is required.');
      return;
    }
    // In items mode the amount isn't typed, it adds up from the items and charges
    if (totalAmountNum <= 0) {
      setError(isItems ? 'Add at least one item with a price.' : 'Expense amount must be greater than 0.');
      return;
    }
    if (!currentGroup) {
      setError('Please select a group.');
      return;
    }
    if (splitValidationMsg) {
      setError(splitValidationMsg);
      return;
    }
    if (payerValidationMsg) {
      setError(payerValidationMsg);
      return;
    }

    // Build payload
    const payers = manyPayers
      ? payerEntries.map(entry => ({ user_id: entry.userId, amount_paid: entry.amount }))
      : [{ user_id: parseInt(paidById), amount_paid: totalAmountNum }];

    const shares = selectedSplitMemberIds.map(uid => {
      const item = { user_id: uid };
      if (splitType === 'EXACT') {
        item.amount_owed = parseFloat(customValues[uid]) || 0;
      } else if (splitType === 'PERCENTAGE') {
        item.percentage = parseFloat(customValues[uid]) || 0;
      } else if (isShares) {
        item.share_units = unitsOf(uid);
      }
      return item;
    });

    try {
      setSubmitting(true);
      setError(null);

      const expenseData = {
        group_id: currentGroup.id,
        description: description.trim(),
        split_note: splitNote,
        amount: totalAmountNum,
        category,
        split_type: splitType,
        date,
        payers,
        shares: isItems ? [] : shares,
        actor_id: activeUser ? activeUser.id : undefined
      };
      if (isItems) {
        expenseData.items = items.map(item => ({
          name: item.name.trim() || 'Item',
          price: parseFloat(item.price) || 0,
          assigned_member_ids: item.assigned,
          shares: item.shares || {},
        }));
      }

      if (editingExpense) {
        await api.updateExpense(editingExpense.id, expenseData);
      } else {
        await api.createExpense({
          ...expenseData,
          created_by_id: activeUser ? activeUser.id : parseInt(paidById)
        });
      }

      onExpenseAdded();
      onClose();
    } catch (err) {
      setError(err.message || (editingExpense ? 'Failed to save changes.' : 'Failed to create expense.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-overlay">
      <div className="modal-content" style={{ maxWidth: '620px' }}>
        <div className="modal-header">
          <h3 style={{ fontSize: '1.2rem', fontWeight: 700, color: '#ffffff', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Receipt size={20} color="var(--accent-primary)" />
            <span>{editingExpense ? 'Edit Expense' : 'Add Group Expense'}</span>
          </h3>
          <button onClick={onClose} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}>
            <X size={20} />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="modal-body">
            {error && (
              <div style={{
                padding: '0.75rem 1rem',
                backgroundColor: 'var(--bg-negative-light)',
                border: '1px solid var(--color-negative)',
                borderRadius: 'var(--radius-md)',
                color: 'var(--color-negative)',
                fontSize: '0.85rem',
                marginBottom: '1.25rem'
              }}>
                {error}
              </div>
            )}

            {/* Group Selection */}
            <div className="form-group">
              <label className="form-label">Split Group</label>
              <select
                className="form-select"
                value={selectedGroupId}
                onChange={(e) => setSelectedGroupId(e.target.value)}
                disabled={Boolean(editingExpense)}
              >
                {groups.map(g => (
                  <option key={g.id} value={g.id}>
                    {g.name} ({g.currency || '$'})
                  </option>
                ))}
              </select>
            </div>

            {/* Expense Description & Amount Row */}
            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '1rem' }}>
              <div className="form-group">
                <label className="form-label">Expense Description *</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="e.g. Dinner, Uber ride, Grocery bill"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  autoFocus={!editingExpense}
                />
              </div>

              <div className="form-group">
                <label className="form-label">Amount ({currentGroup ? currentGroup.currency : '$'}) *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  className="form-input"
                  placeholder="0.00"
                  value={isItems ? (totalAmountNum || '') : amount}
                  onChange={(e) => setAmount(e.target.value)}
                  readOnly={isItems}
                  title={isItems ? 'Adds up from the items and charges below' : undefined}
                  style={isItems ? { opacity: 0.7, cursor: 'not-allowed' } : undefined}
                />
              </div>
            </div>

            <div className="form-group">
              <label className="form-label" htmlFor="expense-split-note">Note (optional)</label>
              <textarea id="expense-split-note" className="form-input" rows={3}
                placeholder="Add a note for this split" value={splitNote}
                onChange={e => setSplitNote(e.target.value)} />
            </div>

            {/* Category, Date & Paid By */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '0.85rem' }}>
              <div className="form-group">
                <label className="form-label">Category</label>
                <select className="form-select" value={category} onChange={(e) => setCategory(e.target.value)}>
                  <option value="FOOD">🍔 Food & Dining</option>
                  <option value="UTILITIES">💡 Utilities & Bills</option>
                  <option value="TRANSPORT">🚗 Transport</option>
                  <option value="ENTERTAINMENT">🎟️ Entertainment</option>
                  <option value="SHOPPING">🛍️ Shopping</option>
                  <option value="OTHER">📦 Other</option>
                </select>
              </div>

              <div className="form-group">
                <label className="form-label">Date</label>
                <input
                  type="date"
                  className="form-input"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                />
              </div>

              <div className="form-group">
                <label className="form-label">Paid By</label>
                {manyPayers ? (
                  <div style={{ fontSize: '0.825rem', color: 'var(--text-muted)', padding: '0.5rem 0' }}>
                    {payerEntries.length || 'No'} {payerEntries.length === 1 ? 'person' : 'people'} below
                  </div>
                ) : (
                  <select className="form-select" value={paidById} onChange={(e) => setPaidById(e.target.value)}>
                    {groupMembers.map(m => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setManyPayers(!manyPayers);
                    if (manyPayers) setPayerAmounts({});
                  }}
                  style={{
                    background: 'none', border: 'none', padding: '0.25rem 0 0', cursor: 'pointer',
                    color: 'var(--accent-primary)', fontSize: '0.75rem', fontWeight: 600, textAlign: 'left'
                  }}
                >
                  {manyPayers ? 'One person paid' : 'Split the payment'}
                </button>
              </div>
            </div>

            {manyPayers && (
              <div style={{
                marginTop: '0.25rem',
                padding: '0.7rem 0.85rem',
                backgroundColor: 'rgba(15, 23, 42, 0.5)',
                border: '1px solid var(--border-color)',
                borderRadius: 'var(--radius-md)'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.5rem', gap: '0.5rem' }}>
                  <span style={{ fontSize: '0.75rem', fontWeight: 800, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                    Who paid, and how much
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      const chosen = Object.keys(payerAmounts);
                      const ids = chosen.length > 0 ? chosen : groupMembers.map(m => String(m.id));
                      const each = round2(totalAmountNum / ids.length);
                      const amounts = {};
                      ids.forEach((id, index) => {
                        // The first one absorbs the rounding so the parts add up exactly
                        amounts[id] = String(index === 0 ? round2(totalAmountNum - each * (ids.length - 1)) : each);
                      });
                      setPayerAmounts(amounts);
                    }}
                    style={{ padding: '0.2rem 0.5rem', fontSize: '0.7rem' }}
                    disabled={totalAmountNum <= 0}
                  >
                    Divide evenly
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                  {groupMembers.map(m => {
                    const ticked = String(m.id) in payerAmounts;
                    return (
                      <div key={m.id} style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                        <input
                          type="checkbox"
                          checked={ticked}
                          onChange={() => {
                            const next = { ...payerAmounts };
                            if (ticked) delete next[m.id];
                            else next[m.id] = '';
                            setPayerAmounts(next);
                          }}
                          style={{ accentColor: 'var(--accent-primary)', cursor: 'pointer' }}
                        />
                        <span style={{ fontSize: '0.85rem', color: '#ffffff', flex: 1, opacity: ticked ? 1 : 0.5 }}>
                          {m.name}
                        </span>
                        {ticked && (
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            className="form-input"
                            placeholder="0.00"
                            value={payerAmounts[m.id]}
                            onChange={(e) => setPayerAmounts({ ...payerAmounts, [m.id]: e.target.value })}
                            style={{ width: '110px', padding: '0.3rem 0.5rem', fontSize: '0.825rem' }}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>

                <div style={{ marginTop: '0.5rem', fontSize: '0.775rem', color: payerValidationMsg ? 'var(--color-negative)' : 'var(--text-muted)' }}>
                  {payerValidationMsg || `${currencySymbol}${paidSoFar.toFixed(2)} of ${currencySymbol}${totalAmountNum.toFixed(2)} accounted for.`}
                </div>
              </div>
            )}

            {/* Split Mode Selector */}
            <div style={{ marginTop: '1rem', marginBottom: '0.85rem' }}>
              <label className="form-label">Split Options</label>
              <div className="tab-group">
                <button
                  type="button"
                  className={`tab-btn ${splitType === 'EQUAL' ? 'active' : ''}`}
                  onClick={() => setSplitType('EQUAL')}
                >
                  Split Equally
                </button>
                <button
                  type="button"
                  className={`tab-btn ${splitType === 'EXACT' ? 'active' : ''}`}
                  onClick={() => setSplitType('EXACT')}
                >
                  Exact Amounts
                </button>
                <button
                  type="button"
                  className={`tab-btn ${splitType === 'PERCENTAGE' ? 'active' : ''}`}
                  onClick={() => setSplitType('PERCENTAGE')}
                >
                  By Percentages (%)
                </button>
                <button
                  type="button"
                  className={`tab-btn ${isShares ? 'active' : ''}`}
                  onClick={() => {
                    setSplitType('SHARES');
                    // One share each to begin with, so it starts out an even split
                    setShareUnits(current => Object.fromEntries(
                      selectedSplitMemberIds.map(id => [id, current[id] ?? '1'])
                    ));
                  }}
                >
                  By shares
                </button>
                <button
                  type="button"
                  className={`tab-btn ${splitType === 'ITEMS' ? 'active' : ''}`}
                  onClick={() => {
                    setSplitType('ITEMS');
                    if (items.length === 0) setItems([blankItem(effectiveMembers.map(m => m.id))]);
                  }}
                >
                  By items
                </button>
              </div>
            </div>

            {/* Inactive members configuration banner */}
            {hasInactiveMembers && (
              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0.45rem 0.75rem',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'rgba(239, 68, 68, 0.1)',
                border: '1px solid rgba(239, 68, 68, 0.25)',
                marginBottom: '0.85rem',
                fontSize: '0.75rem'
              }}>
                <span style={{ color: 'var(--text-muted)' }}>
                  {inactiveMembers.length} inactive member{inactiveMembers.length > 1 ? 's' : ''} in group ({inactiveMembers.map(m => m.name.split(' ')[0]).join(', ')})
                </span>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer', color: '#ffffff', fontWeight: 600 }}>
                  <input
                    type="checkbox"
                    checked={includeInactive}
                    onChange={(e) => setIncludeInactive(e.target.checked)}
                    style={{ cursor: 'pointer', accentColor: 'var(--accent-primary)' }}
                  />
                  Include inactive
                </label>
              </div>
            )}

            {/* Items, when the bill is split line by line */}
            {isItems ? (
              <div>
                {splitValidationMsg && (
                  <div style={{ fontSize: '0.8rem', color: 'var(--color-negative)', marginBottom: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                    <AlertCircle size={14} />
                    <span>{splitValidationMsg}</span>
                  </div>
                )}
                <ItemsEditor
                  members={effectiveMembers}
                  items={items}
                  onItemsChange={setItems}
                  charges={charges}
                  onChargesChange={setCharges}
                  currency={currentGroup ? currentGroup.currency : '₹'}
                  payerId={primaryPayerId}
                />
              </div>
            ) : (
            /* Split Participants Breakdown List */
            <div style={{
              backgroundColor: 'rgba(15, 23, 42, 0.5)',
              border: '1px solid var(--border-color)',
              borderRadius: 'var(--radius-md)',
              padding: '0.85rem',
              maxHeight: '180px',
              overflowY: 'auto'
            }}>
              {splitValidationMsg && (
                <div style={{ fontSize: '0.8rem', color: 'var(--color-negative)', marginBottom: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                  <AlertCircle size={14} />
                  <span>{splitValidationMsg}</span>
                </div>
              )}

              {isShares && totalUnits > 0 && (
                <div style={{ fontSize: '0.775rem', color: 'var(--text-muted)', marginBottom: '0.5rem' }}>
                  {totalUnits} share{totalUnits === 1 ? '' : 's'} in all
                  {totalAmountNum > 0 && ` · ${currencySymbol}${round2(totalAmountNum / totalUnits).toFixed(2)} a share`}
                </div>
              )}

              {effectiveMembers.map(m => {
                const isSelected = selectedSplitMemberIds.includes(m.id);
                const equalShare = totalAmountNum > 0 && selectedSplitMemberIds.length > 0 && isSelected
                  ? (totalAmountNum / selectedSplitMemberIds.length).toFixed(2)
                  : '0.00';

                return (
                  <div
                    key={m.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '0.45rem 0.65rem',
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: isSelected ? 'rgba(30, 41, 59, 0.8)' : 'transparent',
                      marginBottom: '0.25rem'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleSplitMember(m.id)}
                        style={{ accentColor: 'var(--accent-primary)', cursor: 'pointer' }}
                      />
                      <img
                        src={m.avatar_url || `https://api.dicebear.com/7.x/avataaars/svg?seed=${m.name}`}
                        alt={m.name}
                        className="avatar"
                        style={{ width: '26px', height: '26px' }}
                      />
                      <span style={{ fontSize: '0.875rem', color: '#ffffff', opacity: isSelected ? 1 : 0.5 }}>
                        {m.name}
                      </span>
                      {m.is_active === false && (
                        <span style={{
                          fontSize: '0.65rem',
                          padding: '1px 5px',
                          borderRadius: '4px',
                          backgroundColor: 'rgba(239, 68, 68, 0.2)',
                          color: '#f87171',
                          marginLeft: '0.35rem',
                          fontWeight: 600
                        }}>
                          Inactive
                        </span>
                      )}
                    </div>

                    <div>
                      {splitType === 'EQUAL' && isSelected && (
                        <span style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-muted)' }}>
                          {currentGroup ? currentGroup.currency : '$'}{equalShare}
                        </span>
                      )}

                      {splitType === 'EXACT' && isSelected && (
                        <input
                          type="number"
                          step="0.01"
                          className="form-input"
                          style={{ width: '100px', padding: '0.3rem 0.5rem', fontSize: '0.85rem' }}
                          placeholder="0.00"
                          value={customValues[m.id] || ''}
                          onChange={(e) => handleCustomValueChange(m.id, e.target.value)}
                        />
                      )}

                      {isShares && isSelected && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                          <span style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-muted)', minWidth: '58px', textAlign: 'right' }}>
                            {currencySymbol}{(sharePreview[m.id] || 0).toFixed(2)}
                          </span>
                          <button
                            type="button"
                            onClick={() => stepShare(m.id, -1)}
                            disabled={unitsOf(m.id) <= 0}
                            title="One share fewer"
                            style={stepperStyle(unitsOf(m.id) <= 0)}
                          >
                            −
                          </button>
                          <input
                            type="number"
                            min="0"
                            step="1"
                            className="form-input"
                            style={{ width: '48px', padding: '0.3rem 0.35rem', fontSize: '0.85rem', textAlign: 'center' }}
                            placeholder="0"
                            value={shareUnits[m.id] ?? ''}
                            onChange={(e) => setShareUnits({ ...shareUnits, [m.id]: e.target.value })}
                            aria-label={`Shares for ${m.name}`}
                          />
                          <button
                            type="button"
                            onClick={() => stepShare(m.id, 1)}
                            title="One share more"
                            style={stepperStyle(false)}
                          >
                            +
                          </button>
                        </div>
                      )}

                      {splitType === 'PERCENTAGE' && isSelected && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                          <input
                            type="number"
                            step="0.1"
                            className="form-input"
                            style={{ width: '75px', padding: '0.3rem 0.5rem', fontSize: '0.85rem' }}
                            placeholder="0"
                            value={customValues[m.id] || ''}
                            onChange={(e) => handleCustomValueChange(m.id, e.target.value)}
                          />
                          <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>%</span>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            )}
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={submitting}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? 'Saving...' : (editingExpense ? 'Save Changes' : 'Save Expense')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

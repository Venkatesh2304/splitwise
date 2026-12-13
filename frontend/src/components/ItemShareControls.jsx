import React from 'react';

export const itemUnits = (shares, id) => shares?.[id] ?? 1;

export default function ItemShareControls({ members, shares, onChange, itemName }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', marginTop: '0.5rem' }}>
      {members.map(member => {
        const units = itemUnits(shares, member.id);
        return (
          <div key={member.id} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem' }}>
            <span style={{ flex: 1 }}>{member.name}</span>
            <button type="button" className="btn btn-secondary btn-sm"
              aria-label={'Decrease shares for ' + member.name + ' in ' + itemName}
              disabled={units <= 1} onClick={() => onChange({ ...shares, [member.id]: units - 1 })}>−</button>
            <span aria-live="polite" style={{ minWidth: '4rem', textAlign: 'center' }}>{units} {units === 1 ? 'share' : 'shares'}</span>
            <button type="button" className="btn btn-secondary btn-sm"
              aria-label={'Increase shares for ' + member.name + ' in ' + itemName}
              onClick={() => onChange({ ...shares, [member.id]: units + 1 })}>+</button>
          </div>
        );
      })}
    </div>
  );
}

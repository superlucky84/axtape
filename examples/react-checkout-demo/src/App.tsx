import { useState } from 'react';

const ITEMS = Array.from({ length: 12 }, (_, i) => ({
  id: i + 1,
  name: `Developer Merch Pack #${i + 1}`,
  price: 29 + i * 3,
}));

export function App() {
  const params = new URLSearchParams(window.location.search);
  const fixed = params.get('mode') === 'fixed';

  const [email, setEmail] = useState('');
  const [couponApplied, setCouponApplied] = useState(false);
  const [orderStatus, setOrderStatus] = useState<'idle' | 'paid'>('idle');

  return (
    <div style={{ fontFamily: 'system-ui, sans-serif', padding: 16, paddingBottom: fixed ? 140 : 40 }}>
      <header style={{ marginBottom: 12 }}>
        <h1 style={{ fontSize: 20, margin: 0 }}>bugtape React Checkout Demo</h1>
        <p style={{ margin: '4px 0 0', fontSize: 13, color: '#475569' }}>
          Mode: <strong>{fixed ? 'fixed' : 'buggy'}</strong>
        </p>
      </header>

      <section
        id="cart-scroll"
        aria-label="Cart items"
        style={{
          height: 150,
          overflowY: 'auto',
          border: '1px solid #cbd5e1',
          borderRadius: 8,
          marginBottom: 14,
        }}
      >
        <div
          id="cart-sticky-header"
          style={{
            position: 'sticky',
            top: 0,
            background: '#0f172a',
            color: '#fff',
            padding: '6px 10px',
            fontSize: 12,
            zIndex: 5,
          }}
        >
          Order Items ({ITEMS.length})
        </div>
        {ITEMS.map(item => (
          <div
            key={item.id}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              padding: '8px 10px',
              borderBottom: '1px solid #e2e8f0',
              fontSize: 13,
            }}
          >
            <span>{item.name}</span>
            <strong>${item.price}</strong>
          </div>
        ))}
      </section>

      <div id="coupon-flex" style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
        <div
          id="coupon-card"
          style={{
            position: 'relative',
            zIndex: 1,
            transform: fixed ? 'none' : 'translateZ(0)',
            overflow: fixed ? 'visible' : 'hidden',
            width: fixed ? 'auto' : 130,
            padding: 4,
            border: '1px solid #cbd5e1',
            borderRadius: 6,
          }}
        >
          <button
            id="apply-discount"
            data-testid="apply-discount"
            type="button"
            onClick={() => setCouponApplied(true)}
            style={{
              width: fixed ? 180 : 230,
              height: 36,
              background: '#e2e8f0',
              color: '#0f172a',
              border: '1px solid #94a3b8',
              borderRadius: 4,
              cursor: 'pointer',
            }}
          >
            {couponApplied ? '20% Discount Applied' : 'Apply 20% VIP Discount'}
          </button>
        </div>

        <button
          id="express-pay"
          type="button"
          onClick={fixed ? () => setOrderStatus('paid') : undefined}
          style={{
            height: 44,
            padding: '0 12px',
            background: '#111827',
            color: '#ffffff',
            border: 0,
            borderRadius: 6,
          }}
        >
          Express Pay
        </button>
      </div>

      <div style={{ marginBottom: 16 }}>
        <label htmlFor="checkout-email" style={{ display: 'block', fontSize: 13, marginBottom: 4 }}>
          Receipt Email
        </label>
        <input
          id="checkout-email"
          type="email"
          placeholder="you@company.com"
          value={email}
          onChange={e => setEmail(e.target.value)}
          style={{ width: '100%', boxSizing: 'border-box', height: 42, padding: '0 10px' }}
        />
      </div>

      <p id="order-status" style={{ fontSize: 13 }}>
        Status: {orderStatus}
      </p>

      <button
        id="checkout-submit"
        data-testid="checkout-submit"
        type="button"
        onClick={() => setOrderStatus('paid')}
        style={{
          position: 'fixed',
          bottom: fixed ? 74 : 0,
          left: 16,
          right: 16,
          height: 50,
          zIndex: 10,
          background: '#2563eb',
          color: '#ffffff',
          border: 0,
          borderRadius: 8,
          fontSize: 15,
          fontWeight: 700,
        }}
      >
        Complete Checkout
      </button>

      <div
        id="sticky-promo"
        style={{
          position: 'fixed',
          bottom: 0,
          left: 0,
          right: 0,
          height: 60,
          zIndex: 30,
          background: '#0f172a',
          color: '#f8fafc',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 13,
        }}
      >
        Free shipping on orders over $99!
      </div>
    </div>
  );
}

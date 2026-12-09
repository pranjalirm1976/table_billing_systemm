import '@pos/ui/styles.css';
import type { GuestHome } from '@pos/contracts';
import { Button, RequestError } from '@pos/ui';
import { type ReactNode, StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useCart } from './cart.ts';
import { CartBar, CartSheet } from './cart-sheet.tsx';
import { Feedback } from './feedback.tsx';
import { useHome } from './live.ts';
import { MenuView } from './menu.tsx';
import { ReceiptPage } from './receipt.tsx';
import { TableView } from './table.tsx';

const token = location.pathname.match(/^\/t\/([\w-]{22,64})\/?$/)?.[1];
const receipt = location.pathname.match(/^\/r\/([\w-]{22,64})\/?$/)?.[1];

function App() {
  if (receipt) return <ReceiptPage token={receipt} />;
  if (!token)
    return (
      <Message title="Scan the code on your table">Open the camera of your phone and point it at the code.</Message>
    );
  return <Restaurant token={token} />;
}

function Restaurant({ token }: { token: string }) {
  const { home, error, reload, setVisit } = useHome(token);
  const cart = useCart(token, home?.menu);

  if (error instanceof RequestError && error.status && error.status < 500) {
    const limited = error.status === 429;
    return (
      <Message title={limited ? 'One moment, please' : 'This code does not work'}>
        {limited ? 'Many people are opening the menu right now.' : 'It may have been replaced. Please ask our staff.'}
        <Button look="plain" onClick={reload}>
          Try again
        </Button>
      </Message>
    );
  }
  if (!home) {
    return error ? (
      <Message title="The menu could not be loaded">
        Check your internet connection.
        <Button onClick={reload}>Try again</Button>
      </Message>
    ) : (
      <p role="status" className="p-6 text-quiet">
        Opening the menu
      </p>
    );
  }
  if (home.visit.status === 'closed') {
    return (
      <Message title="Thank you for your visit">
        {home.restaurant} has closed this table. To order again, scan the code on your table.
        {home.visit.orders.length > 0 && <Feedback restaurant={home.restaurant} />}
      </Message>
    );
  }
  return <Open home={home} cart={cart} reload={reload} setVisit={setVisit} />;
}

type Props = {
  home: GuestHome;
  cart: ReturnType<typeof useCart>;
  reload: () => Promise<void>;
  setVisit: (visit: GuestHome['visit']) => void;
};

function Open({ home, cart, reload, setVisit }: Props) {
  const [tab, setTab] = useState<'menu' | 'table'>('menu');
  const [cartOpen, setCartOpen] = useState(false);
  const { visit } = home;
  const go = (next: typeof tab) => {
    setTab(next);
    scrollTo(0, 0);
  };
  return (
    <div className="mx-auto min-h-dvh max-w-2xl bg-white pb-28">
      <header className="sticky top-0 z-10 flex h-16 items-stretch justify-between bg-white">
        <h1 className="min-w-0 self-center truncate px-4 text-2xl font-semibold">{home.restaurant}</h1>
        {/* Always the first thing next to the name: a guest who changed tables must notice. */}
        <p className="grid shrink-0 content-center bg-brand px-4 py-2 text-center text-white">
          <span className="text-sm leading-tight">Table</span>
          <span className="text-2xl leading-tight font-semibold">{visit.table}</span>
        </p>
      </header>
      <nav className="grid grid-cols-2 border-b border-line">
        {(['menu', 'table'] as const).map((name) => (
          <button
            key={name}
            type="button"
            aria-current={tab === name ? 'page' : undefined}
            onClick={() => go(name)}
            className={`min-h-12 border-b-4 font-semibold ${tab === name ? 'border-brand' : 'border-transparent text-quiet'}`}
          >
            {name === 'menu' ? 'Menu' : `Our table${visit.orders.length ? ` (${visit.orders.length})` : ''}`}
          </button>
        ))}
      </nav>
      {!visit.can_order && (
        <p role="status" className="bg-wait-soft px-4 py-3 text-wait">
          Please order with our staff. You can still read the menu here.
        </p>
      )}
      {tab === 'menu' ? (
        <MenuView menu={home.menu} cart={cart} canOrder={visit.can_order && visit.status !== 'billing'} />
      ) : (
        <TableView home={home} setVisit={setVisit} />
      )}
      {cart.lines.length > 0 && !cartOpen && <CartBar cart={cart} onOpen={() => setCartOpen(true)} />}
      {cartOpen && (
        <CartSheet
          home={home}
          cart={cart}
          reload={reload}
          onClose={() => setCartOpen(false)}
          onSent={(next) => {
            setVisit(next);
            setCartOpen(false);
            go('table');
          }}
        />
      )}
    </div>
  );
}

const Message = ({ title, children }: { title: string; children: ReactNode }) => (
  <main className="mx-auto grid min-h-dvh max-w-md content-center justify-items-start gap-4 p-6">
    <h1 className="text-3xl font-semibold">{title}</h1>
    {children}
  </main>
);

const element = document.getElementById('root');
if (!element) throw new Error('index.html has no #root');
createRoot(element).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

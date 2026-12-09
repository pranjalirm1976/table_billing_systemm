// The receipt a guest opens from a link or a WhatsApp message: the bill exactly as it was
// printed, with any credit notes below it, and a PDF to keep.
import type { PrintLine, Receipt } from '@pos/contracts';
import { api, apiUrl, RequestError } from '@pos/ui';
import { useEffect, useState } from 'react';

export function ReceiptPage({ token }: { token: string }) {
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api
      .get<Receipt>(`/public/receipts/${token}`)
      .then((answer) => {
        setReceipt(answer);
        document.title = `${answer.restaurant}, bill ${answer.doc_number}`;
      })
      .catch(setError);
  }, [token]);

  if (error) {
    const missing = error instanceof RequestError && error.status === 404;
    return (
      <main className="mx-auto grid min-h-dvh max-w-md content-center gap-2 p-6 text-center">
        <h1 className="text-2xl font-semibold">
          {missing ? 'This receipt is not here' : 'The receipt could not be loaded'}
        </h1>
        <p className="text-quiet">
          {missing
            ? 'The bill may have been replaced by a new one. Please ask the restaurant.'
            : 'Check your internet connection.'}
        </p>
      </main>
    );
  }
  if (!receipt) {
    return (
      <p role="status" className="p-6 text-quiet">
        Opening the receipt
      </p>
    );
  }
  return (
    <main className="min-h-dvh bg-surface px-4 py-8">
      <article
        aria-label={`Bill ${receipt.doc_number}`}
        className="mx-auto grid max-w-sm gap-0.5 bg-white px-5 py-6 text-sm shadow-[0_1px_0_var(--color-line)]"
      >
        {receipt.lines.map((line, i) => (
          <Line key={i} line={line} />
        ))}
      </article>
      <div className="mx-auto mt-6 flex max-w-sm flex-wrap justify-center gap-3">
        <a
          href={apiUrl(`/public/receipts/${token}/pdf`)}
          className="grid min-h-12 place-items-center rounded-base bg-brand px-5 font-semibold text-white"
        >
          Download PDF
        </a>
      </div>
    </main>
  );
}

function Line({ line }: { line: PrintLine }) {
  if ('rule' in line) return <hr className="my-2 border-0 border-t border-dashed border-line" />;
  if (!line.text && !line.right) return <div className="h-4" />;
  const size = line.big ? 'text-lg' : '';
  const weight = line.bold ? 'font-semibold' : '';
  if (line.center) return <p className={`text-center ${size} ${weight}`}>{line.text}</p>;
  return (
    <p className={`flex justify-between gap-4 ${size} ${weight}`}>
      <span>{line.text}</span>
      {line.right && <span className="shrink-0 tabular-nums">{line.right}</span>}
    </p>
  );
}

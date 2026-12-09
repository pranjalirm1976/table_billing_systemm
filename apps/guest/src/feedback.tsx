// After the visit: one tap for stars, a few words if the guest likes. Sent once per phone.
import { api, Button, RequestError } from '@pos/ui';
import { useState } from 'react';

const WORDS = ['', 'Poor', 'Not good', 'All right', 'Good', 'Excellent'];

export function Feedback({ restaurant }: { restaurant: string }) {
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [state, setState] = useState<'open' | 'sending' | 'sent' | 'failed'>('open');
  if (state === 'sent') return <p role="status">Thank you. {restaurant} reads every rating.</p>;

  const send = async () => {
    setState('sending');
    try {
      await api.post('/public/feedback', { rating, comment: comment.trim() || null });
      setState('sent');
    } catch (error) {
      // Already rated from this phone: as good as sent.
      setState(error instanceof RequestError && error.code === 'FEEDBACK_GIVEN' ? 'sent' : 'failed');
    }
  };
  return (
    <form
      className="grid w-full gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (rating) void send();
      }}
    >
      <fieldset className="grid gap-2">
        <legend className="mb-2 font-semibold">How was it?</legend>
        <div className="flex gap-1">
          {[1, 2, 3, 4, 5].map((n) => (
            <label key={n} className="cursor-pointer">
              <input
                type="radio"
                name="rating"
                value={n}
                checked={rating === n}
                onChange={() => setRating(n)}
                className="peer sr-only"
              />
              <span
                aria-hidden
                className={`grid size-14 place-items-center rounded-base text-3xl peer-focus-visible:outline-2 peer-focus-visible:outline-brand ${
                  n <= rating ? 'text-brand' : 'text-line'
                }`}
              >
                ★
              </span>
              <span className="sr-only">
                {n} {n === 1 ? 'star' : 'stars'}, {WORDS[n]}
              </span>
            </label>
          ))}
        </div>
        <p className="min-h-6 text-quiet">{WORDS[rating]}</p>
      </fieldset>
      {rating > 0 && (
        <label className="grid gap-1">
          Anything to tell us? (optional)
          <textarea
            value={comment}
            maxLength={1000}
            rows={3}
            onChange={(event) => setComment(event.target.value)}
            className="rounded-base border border-line p-3"
          />
        </label>
      )}
      {state === 'failed' && (
        <p role="alert" className="text-late">
          It could not be sent. Check your internet connection and try again.
        </p>
      )}
      <Button type="submit" disabled={!rating || state === 'sending'}>
        Send rating
      </Button>
    </form>
  );
}

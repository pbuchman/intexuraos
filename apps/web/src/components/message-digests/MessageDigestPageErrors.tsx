import { AlertTriangle, Newspaper, RefreshCw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Layout } from '@/components/Layout';

export function MessageDigestNotFound(): React.JSX.Element {
  return (
    <Layout>
      <section className="mx-auto flex min-h-80 w-full max-w-3xl flex-col items-center justify-center rounded-xl border border-slate-200 bg-white p-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <Newspaper aria-hidden="true" className="h-10 w-10 text-slate-400" />
        <h1 className="mt-4 text-2xl font-bold text-slate-950 dark:text-slate-50">
          Message Digest not found
        </h1>
        <p className="mt-2 max-w-lg text-sm leading-6 text-slate-600 dark:text-slate-400">
          This digest does not exist or is not available to this account.
        </p>
        <Link
          to="/whatsapp/message-digests"
          className="mt-5 inline-flex min-h-11 items-center justify-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
        >
          Back to Message Digests
        </Link>
      </section>
    </Layout>
  );
}

export function MessageDigestLoadError({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => Promise<void>;
}): React.JSX.Element {
  return (
    <Layout>
      <section className="mx-auto flex min-h-80 w-full max-w-3xl flex-col items-center justify-center rounded-xl border border-red-200 bg-white p-8 text-center shadow-sm dark:border-red-900 dark:bg-slate-900">
        <AlertTriangle aria-hidden="true" className="h-10 w-10 text-red-500" />
        <h1 className="mt-4 text-2xl font-bold text-slate-950 dark:text-slate-50">
          Couldn’t load Message Digest
        </h1>
        <p
          role="alert"
          className="mt-2 max-w-lg text-sm leading-6 text-slate-600 dark:text-slate-400"
        >
          {message}
        </p>
        <button
          type="button"
          onClick={(): void => {
            void onRetry();
          }}
          className="mt-5 inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
        >
          <RefreshCw aria-hidden="true" className="h-4 w-4" />
          Retry
        </button>
      </section>
    </Layout>
  );
}

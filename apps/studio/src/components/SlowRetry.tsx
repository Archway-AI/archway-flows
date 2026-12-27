'use client';

import { useEffect, useState } from 'react';

export function SlowRetry({ retry, publicPage = false }: { retry: () => void; publicPage?: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 5000);
    return () => clearTimeout(timer);
  }, []);
  if (!slow) return null;
  return (
    <button type="button" className={publicPage ? 'w5b-button w5b-button-customer' : 'studio-button'} onClick={retry}>
      Try again
    </button>
  );
}

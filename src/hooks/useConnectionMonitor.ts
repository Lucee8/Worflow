/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import {
  createBrowserFirebaseConnectionAdapter,
  createConnectionMonitor,
  type ConnectionMonitorSnapshot,
} from '../db/connectionMonitor';

export function useConnectionMonitor(): ConnectionMonitorSnapshot {
  const monitorRef = React.useRef<ReturnType<typeof createConnectionMonitor> | null>(null);
  if (!monitorRef.current) {
    monitorRef.current = createConnectionMonitor(createBrowserFirebaseConnectionAdapter());
  }

  const [snapshot, setSnapshot] = React.useState<ConnectionMonitorSnapshot>(() =>
    monitorRef.current!.getSnapshot()
  );

  React.useEffect(() => {
    const monitor = monitorRef.current ?? createConnectionMonitor(createBrowserFirebaseConnectionAdapter());
    monitorRef.current = monitor;
    const unsub = monitor.subscribe((next) => {
      setSnapshot(next);
    });
    return () => {
      unsub();
      monitor.dispose();
      if (monitorRef.current === monitor) {
        monitorRef.current = null;
      }
    };
  }, []);

  return snapshot;
}

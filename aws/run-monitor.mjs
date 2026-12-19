import { createNotifier, createStore } from '../backend/aws.js';
import { createNtesClient } from '../backend/ntes.js';
import { runMonitorCycle } from './monitor.mjs';

const rail = createNtesClient();

try {
  const result = await runMonitorCycle({
    store: createStore(),
    notifier: createNotifier(),
    fetchStatus: params => rail.fetchTrainLiveStatus(params)
  });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error('RailRelay monitor cycle failed:', error);
  process.exitCode = 1;
}

// k6 load test for the real Postgres + Redis + HTTP benchmark.
// Usage: k6 run -e BASE_URL=http://127.0.0.1:3000 benchmarks/real-world/k6.js
import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3000';
const MODE = __ENV.MODE || 'tiered'; // unguarded | singleflight | tiered

export const options = {
  scenarios: {
    spike: {
      executor: 'constant-vus',
      vus: 200,
      duration: '15s',
    },
  },
  thresholds: {
    http_req_failed: MODE === 'unguarded' ? [] : ['rate<0.01'],
  },
};

export default function () {
  const res = http.get(`${BASE_URL}/${MODE}/products/42`, {
    timeout: '500ms',
  });
  check(res, {
    'status is 200': (r) => r.status === 200,
  });
}

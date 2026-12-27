import { operations } from '../../center-contract/operations/amap.js';

export function createHandlers({ amap }) {
  return Object.fromEntries(operations.map(({ name }) => [name, args => amap.map(name, args)]));
}

export function createTaxiHandlers({ amap }) {
  return {
    taxi_plan: (args, actor) => amap.plan(args, actor),
    taxi_query: (args, actor) => amap.query(args, actor),
    taxi_order: ({ planId }, actor) => amap.requestOrder(planId, actor),
    taxi_cancel: ({ orderId }, actor) => amap.requestCancel(orderId, actor),
  };
}

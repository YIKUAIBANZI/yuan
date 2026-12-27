export type ActionReceiptView = {
  kind: 'steer' | 'stop' | 'remember';
  turn_id: string;
  text: string;
  ref: string;
};

import { describe, expect, it } from 'vite-plus/test';
import { snappyLiteral, writeRequest } from './remote-write.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('writeRequest', () => {
  it('encodes series as protobuf, labels sorted by name', () => {
    const body = writeRequest([{ labels: { z: 'b', __name__: 'm' }, samples: [[1000, 1.5]] }]);
    // TimeSeries { Label{__name__, m}, Label{z, b}, Sample{1.5, 1000} }
    expect(hex(body)).toBe(
      '0a' +
        '25' +
        '0a' +
        '0d' +
        '0a08' +
        Buffer.from('__name__').toString('hex') +
        '1201' +
        '6d' +
        '0a' +
        '06' +
        '0a01' +
        '7a' +
        '1201' +
        '62' +
        '12' +
        '0c' +
        '09' +
        '000000000000f83f' +
        '10' +
        'e807',
    );
  });

  it('encodes a negative time as a ten-byte varint', () => {
    const body = writeRequest([{ labels: { __name__: 'm' }, samples: [[-1, 0]] }]);
    expect(hex(body).endsWith('10ffffffffffffffffff01')).toBe(true);
  });
});

describe('snappyLiteral', () => {
  it('is the length, then one literal holding the bytes', () => {
    expect(hex(snappyLiteral(new Uint8Array([1, 2, 3])))).toBe('03' + 'fc02000000' + '010203');
    expect(hex(snappyLiteral(new Uint8Array(300)).subarray(0, 7))).toBe('ac02' + 'fc2b010000');
    expect(hex(snappyLiteral(new Uint8Array()))).toBe('00');
  });
});

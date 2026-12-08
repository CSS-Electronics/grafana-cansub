import { normalizeDeviceUrl } from './deviceUrl';

describe('normalizeDeviceUrl', () => {
  it.each([
    ['2c08fbb4-usb.local', 'https://2c08fbb4-usb.local'],
    ['  2c08fbb4-eth.local/ ', 'https://2c08fbb4-eth.local'],
    ['https://2c08fbb4-usb.local/api/can/1/ws', 'https://2c08fbb4-usb.local'],
    ['wss://2c08fbb4-usb.local', 'https://2c08fbb4-usb.local'],
    ['ws://192.168.1.20', 'http://192.168.1.20'],
    ['http://localhost:5000', 'http://localhost:5000'],
    ['10.12.34.1', 'https://10.12.34.1'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeDeviceUrl(input)).toBe(expected);
  });

  it.each([undefined, '', '   ', 'ftp://host', 'https://'])('rejects %p', (input) => {
    expect(normalizeDeviceUrl(input)).toBeNull();
  });
});

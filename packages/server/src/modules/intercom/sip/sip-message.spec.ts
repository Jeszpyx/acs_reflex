import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'bun:test';
import { ManualSipClock } from './sip-clock';
import { SipTransport, sipContactHost } from './sip-transport';
import { buildSipResponse, parseSip, type SipMessage } from './sip-message';

const ANSWER_SDP = fileURLToPath(
  new URL('../../../../../../docs/iflow/recon/F-KD-3323PMC-V4.48.40/intercom/sip/variants/answer-sdp-1-a.txt', import.meta.url),
);

function message(raw: string): SipMessage | null {
  return parseSip(raw);
}

describe('разбор SIP', () => {
  it('компактные заголовки', () => {
    const parsed = message(
      [
        'INVITE sip:5@10.0.0.1 SIP/2.0',
        'v: SIP/2.0/UDP 10.0.0.5:5060;branch=z9hG4bK1;rport',
        'f: <sip:1001@10.0.0.5>;tag=a',
        't: <sip:5@10.0.0.1>',
        'i: abc',
        'm: <sip:1001@10.0.0.5:5060>',
        'c: application/sdp',
        'l: 4',
        '',
        'v=0\n',
      ].join('\r\n'),
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.method).toBe('INVITE');
    expect(parsed!.requestUri).toBe('sip:5@10.0.0.1');
    expect(parsed!.headers).toEqual([
      ['via', 'SIP/2.0/UDP 10.0.0.5:5060;branch=z9hG4bK1;rport'],
      ['from', '<sip:1001@10.0.0.5>;tag=a'],
      ['to', '<sip:5@10.0.0.1>'],
      ['call-id', 'abc'],
      ['contact', '<sip:1001@10.0.0.5:5060>'],
      ['content-type', 'application/sdp'],
      ['content-length', '4'],
    ]);
    expect(parsed!.body).toBe('v=0\n');
  });

  it('несколько Via', () => {
    const parsed = message(
      [
        'INVITE sip:5@10.0.0.1 SIP/2.0',
        'Via: SIP/2.0/UDP 10.0.0.5:5060;branch=z9hG4bK1;rport',
        'Via: SIP/2.0/UDP 10.0.0.4:5060;branch=z9hG4bK2',
        'From: <sip:1001@10.0.0.5>;tag=a',
        'To: <sip:5@10.0.0.1>',
        'Call-ID: abc',
        'CSeq: 1 INVITE',
        'Content-Length: 0',
        '',
        '',
      ].join('\r\n'),
    );
    expect(parsed!.headers.filter(([name]) => name === 'via').map(([, value]) => value)).toEqual([
      'SIP/2.0/UDP 10.0.0.5:5060;branch=z9hG4bK1;rport',
      'SIP/2.0/UDP 10.0.0.4:5060;branch=z9hG4bK2',
    ]);
  });

  it('Content-Length не совпадает — отказ', () => {
    const head = [
      'OPTIONS sip:10.0.0.1 SIP/2.0',
      'Via: SIP/2.0/UDP 10.0.0.5:5060;branch=z9hG4bK1',
      'From: <sip:1001@10.0.0.5>;tag=a',
      'To: <sip:10.0.0.1>',
      'Call-ID: abc',
      'CSeq: 1 OPTIONS',
    ];
    expect(message([...head, 'Content-Length: 10', '', 'v=0'].join('\r\n'))).toBeNull();
    expect(message([...head, 'Content-Length: 0', '', 'x'].join('\r\n'))).toBeNull();
    expect(message([...head, '', ''].join('\r\n'))).toBeNull();
    expect(message('не sip')).toBeNull();
  });
});

describe('сборка ответа', () => {
  const request = parseSip(
    [
      'INVITE sip:5@192.168.1.2 SIP/2.0',
      'Via: SIP/2.0/UDP 10.0.0.5:5060;branch=z9hG4bKabc;rport',
      'Via: SIP/2.0/UDP 10.0.0.4:5060;branch=z9hG4bKdef',
      'From: <sip:1001@10.0.0.5>;tag=fromtag',
      'To: <sip:5@192.168.1.2>',
      'Call-ID: call-1',
      'CSeq: 1 INVITE',
      'Content-Length: 0',
      '',
      '',
    ].join('\r\n'),
  )!;

  it('теги, Via с received/rport', () => {
    const text = buildSipResponse({
      request,
      code: 180,
      toTag: 'totag',
      peer: { address: '10.0.0.5', port: 5060 },
      extra: [['Contact', '<sip:5@192.168.1.2:5060>']],
    });
    expect(text).toBe(
      [
        'SIP/2.0 180 Ringing',
        'Via: SIP/2.0/UDP 10.0.0.5:5060;branch=z9hG4bKabc;rport=5060;received=10.0.0.5',
        'Via: SIP/2.0/UDP 10.0.0.4:5060;branch=z9hG4bKdef',
        'From: <sip:1001@10.0.0.5>;tag=fromtag',
        'To: <sip:5@192.168.1.2>;tag=totag',
        'Call-ID: call-1',
        'CSeq: 1 INVITE',
        'Server: reflex',
        'Contact: <sip:5@192.168.1.2:5060>',
        'Content-Length: 0',
        '',
        '',
      ].join('\r\n'),
    );
    const trying = buildSipResponse({ request, code: 100, toTag: 'totag', peer: { address: '10.0.0.5', port: 5060 } });
    expect(trying).toContain('To: <sip:5@192.168.1.2>\r\n');
    expect(trying).not.toContain('tag=totag');
  });

  it('снимок 180 и 200 — как разведка 210 (С1)', () => {
    // Вариант a: 180 без тела, 200 с SDP из образца. Заголовки — порядок response() разведки, Server: reflex.
    const sdp = readFileSync(ANSWER_SDP, 'utf8')
      .replaceAll('<user>', '1001')
      .replaceAll('<session>', '1')
      .replaceAll('<version>', '1')
      .replaceAll('<ip>', '192.168.1.2')
      .replace(/\r?\n/g, '\r\n')
      .replace(/(?<!\r\n)$/, '\r\n');
    const ringing = buildSipResponse({
      request,
      code: 180,
      toTag: 'totag',
      peer: { address: '10.0.0.5', port: 5060 },
      extra: [['Contact', '<sip:5@192.168.1.2:5060>']],
    });
    const answer = buildSipResponse({
      request,
      code: 200,
      toTag: 'totag',
      peer: { address: '10.0.0.5', port: 5060 },
      extra: [['Contact', '<sip:5@192.168.1.2:5060>']],
      body: sdp,
    });
    const head = [
      'Via: SIP/2.0/UDP 10.0.0.5:5060;branch=z9hG4bKabc;rport=5060;received=10.0.0.5',
      'Via: SIP/2.0/UDP 10.0.0.4:5060;branch=z9hG4bKdef',
      'From: <sip:1001@10.0.0.5>;tag=fromtag',
      'To: <sip:5@192.168.1.2>;tag=totag',
      'Call-ID: call-1',
      'CSeq: 1 INVITE',
      'Server: reflex',
      'Contact: <sip:5@192.168.1.2:5060>',
    ];
    expect(ringing).toBe(['SIP/2.0 180 Ringing', ...head, 'Content-Length: 0', '', ''].join('\r\n'));
    expect(answer).toBe(
      ['SIP/2.0 200 OK', ...head, 'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(sdp, 'latin1')}`, '', sdp].join('\r\n'),
    );
  });
});

describe('ведро лимита', () => {
  it('не больше числа разрешённых адресов', () => {
    const transport = new SipTransport(new ManualSipClock());
    transport.setAllowed(['10.0.0.1', '10.0.0.2']);
    transport.listen(() => undefined);
    transport.incoming(Buffer.from('a'), { address: '10.0.0.1', port: 1 });
    transport.incoming(Buffer.from('a'), { address: '10.0.0.9', port: 1 });
    expect(transport.bucketCount).toBe(1);
    transport.setAllowed(['10.0.0.2']);
    expect(transport.bucketCount).toBe(0);
    expect(transport.bucketCount).toBeLessThanOrEqual(1);
  });
});

describe('адрес Contact', () => {
  it('явная привязка и петля', () => {
    expect(sipContactHost('127.0.0.1', '10.1.2.3')).toBe('127.0.0.1');
    expect(sipContactHost('0.0.0.0', '127.0.0.1')).toBe('127.0.0.1');
    expect(sipContactHost('::', '127.0.0.8')).toBe('127.0.0.1');
  });

  it('выбирает IPv4 в подсети терминала независимо от интерфейсов машины тестирования', () => {
    const interfaces = () => ({
      eth0: [{ family: 'IPv4' as const, internal: false, address: '10.9.9.1' }],
      eth1: [{ family: 'IPv4' as const, internal: false, address: '192.168.10.5' }],
    });
    expect(sipContactHost('0.0.0.0', '10.9.9.9', interfaces)).toBe('10.9.9.1');
    expect(sipContactHost('0.0.0.0', '10.9.9.9', () => ({}))).toBe('127.0.0.1');
  });
});

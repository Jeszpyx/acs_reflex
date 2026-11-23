# sip-probe events-center (window 1800 s; registrar <recon-pc>:5060/udp; expires 15)

- plan: 1. `a` — 180, 200 OK after --answer-after (PCMU, video recvonly) — as on 2026-10-29; 2. `n` — 180, no answer (until CANCEL)
- answer 3 s after INVITE, our BYE 25 s after 200 OK; subscribeEvent open; DTMF `1#` by rtp 6 s after ACK
- SIP/1 → recon PC, account 1001, expires 15: 200 XML (application/xml) statusCode=1 subStatusCode=ok
- phone book (0 records before): room 5 → 5005: 200 JSON (application/json) statusCode=1 subStatusCode=ok; new record id 10010110005
- subscribe: HTTP 200, 401 round trips 1, content-type `multipart/mixed; boundary=MIME_boundary`
- stopped by stop file C:/Users/Hleb/AppData/Local/Temp/acs-reflex/sip-probe/stop at 433.5 s
- phone book record 10010110005 deleted: 200 JSON (application/json) statusCode=1 subStatusCode=ok
- SIP/1 restored: 200 XML (application/xml) statusCode=1 subStatusCode=ok
- check SIP/1: enabled false, same as before: true
- check phone book: 0 records (before: 0)

## Call 1 — `a`: 180, 200 OK after --answer-after (PCMU, video recvonly) — as on 2026-10-29

- legs: «5005» answered, our BYE +28 s after INVITE
- audio RTP from the terminal: 615 packets, first +0 s after 200 OK; PT 0×614; payload sizes 320×614; not RTP: 4 B `00000000`; level median -54 dBFS, max -11 dBFS; 1 kHz tone in 0 of 1228 blocks of 20 ms
- video RTP from the terminal: 2536 packets (3 empty), 2959640 B, first +0 s after 200 OK; NAL starts 1×612, 7×13, 8×13, 5×13, 0×5; SPS codec avc1.420032; first IDR +0.1 s after 200 OK, IDR interval median 2 s
- у терминала (человек): **трубка поднялась**, тоновые коды слышны, «через небольшой промежуток открыло дверь» (`3/0x400` «дверь открыта удалённо», `5/0x15`/`5/0x16` — в таблице)

| t, s | what |
|---|---|
| 71.7 | ← INVITE «5005», From `<sip:1001@<recon-pc>>;tag=652294819`, auth none; user-agent: `YATE/5.5.0`, allow: `ACK, INVITE, BYE, CANCEL, MESSAGE, OPTIONS, INFO`, content-type: `application/sdp` |
| 71.7 | INVITE SDP: m=audio 9654 RTP/AVP 98 115 0 8 103 104 100 18 101 · a=rtpmap:98 G7221/16000 · a=rtpmap:115 OPUS/16000 · a=rtpmap:0 PCMU/8000 · a=rtpmap:8 PCMA/8000 · a=rtpmap:103 G726-32/8000 · a=rtpmap:104 MP4A-LATM/16000 · a=rtpmap:100 MP4A-LATM/16000 · a=rtpmap:18 G729/8000 · a=rtpmap:101 telephone-event/8000 · a=sendrecv · m=video 9856 RTP/AVP 96 · a=rtpmap:96 H264/90000 · a=fmtp:96 profile-level-id=42801F;packetization-mode=1 · a=sendonly |
| 71.7 | → 100, 180 Ringing |
| 74.7 | → 200 OK (PCMU + telephone-event, video recvonly) |
| 74.7 | audio RTP: first packet from the terminal (4 B) |
| 74.7 | video RTP: first packet |
| 74.7 | ← ACK |
| 78.7 | RTP: 4 beeps sent (PCMU, 20 ms packets), silence follows |
| 80.9 | RTP: telephone-event «1» sent (PT 101, 200 ms) |
| 81.2 | RTP: telephone-event «#» sent (PT 101, 200 ms) |
| 81.4 | stream: AccessControllerEvent 3/0x400 serialNo=5885 (566 B) |
| 81.7 | stream: AccessControllerEvent 5/0x15 serialNo=5886 (564 B) |
| 84.3 | stream: AccessControllerEvent 5/0x16 serialNo=5887 (564 B) |
| 99.7 | → BYE |
| 99.7 | ← SIP/2.0 100 Trying (1 BYE) |
| 100.4 | ← SIP/2.0 200 OK (1 BYE) |
| 104.7 | call over: 5005 — our BYE +28 s after INVITE |

## Station

- у терминала (человек): в 345,9 с нажата кнопка «Центр» — звонил ~минуту, «нет ответа». `INVITE` на станцию не было — только `voiceTalkEvent` (С4)

| t, s | what |
|---|---|
| 0.2 | ← REGISTER 1001, Expires 0, Contact `"recon" <sip:1001@<device>:5060>`, User-Agent `YATE/5.5.0` → 401 |
| 0.2 | ← REGISTER with Digest username="1001", realm="reflex-recon", nonce=…, uri="sip:<recon-pc>:5060", response=…, algorithm=MD5, qop=auth, nc=0000001a, cnonce=…, Expires 0 → 403 |
| 0.5 | stream: ? (108 B) |
| 0.5 | terminal: registerStatus (start) → false |
| 0.7 | stream: AccessControllerEvent 3/0x7a serialNo=5882 (586 B) |
| 0.9 | stream: AccessControllerEvent 3/0x79 serialNo=5883 (586 B) |
| 1.2 | ← REGISTER 1001, Expires 900, Contact `"recon" <sip:1001@<device>:5060>`, User-Agent `YATE/5.5.0` → 401 |
| 1.2 | ← REGISTER with Digest username="1001", realm="reflex-recon", nonce=…, uri="sip:<recon-pc>:5060", response=…, algorithm=MD5, qop=auth, nc=0000001b, cnonce=…, Expires 900 → 200 |
| 1.9 | stream: AccessControllerEvent 2/0x961 serialNo=5884 (586 B) |
| 5.5 | terminal: registerStatus false → true |
| 345.9 | stream: voiceTalkEvent (456 B) cmdType=request target={"communityNumber":"0","unitType":"center","callType":"voice"} |
| 346 | stream: AccessControllerEvent 5/0x33 serialNo=5888 (564 B) |
| 410.4 | stream: voiceTalkEvent (455 B) cmdType=cancel target={"communityNumber":"0","unitType":"center","callType":"voice"} |

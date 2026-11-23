# sip-probe voip-first-center (window 1800 s; registrar <recon-pc>:5060/udp; expires 15)

- plan: 1. `n` — 180, no answer (until CANCEL)
- answer 3 s after INVITE, the terminal hangs up; VoIP first for the whole run; subscribeEvent open
- SIP/1 → recon PC, account 1001, expires 15: 200 XML (application/xml) statusCode=1 subStatusCode=ok
- phone book (0 records before): room 5 → 5005: 200 JSON (application/json) statusCode=1 subStatusCode=ok; new record id 10010110005
- subscribe: HTTP 200, 401 round trips 1, content-type `multipart/mixed; boundary=MIME_boundary`
- stopped by stop file C:/Users/Hleb/AppData/Local/Temp/acs-reflex/sip-probe/stop at 106.7 s
- phone book record 10010110005 deleted: 200 JSON (application/json) statusCode=1 subStatusCode=ok
- SIP/1 restored: 200 XML (application/xml) statusCode=1 subStatusCode=ok
- check SIP/1: enabled false, same as before: true
- check callPriority same as before: true
- check phone book: 0 records (before: 0)

## Station

- у терминала (человек): с VoIP первым в `callPriority` нажата кнопка «Центр» — звонил ~минуту, «нет ответа» (как без смены приоритета). `INVITE` на станцию не было — только `voiceTalkEvent` (С4, С5)

| t, s | what |
|---|---|
| 0.1 | ← REGISTER 1001, Expires 0, Contact `"recon" <sip:1001@<device>:5060>`, User-Agent `YATE/5.5.0` → 401 |
| 0.2 | ← REGISTER with Digest username="1001", realm="reflex-recon", nonce=…, uri="sip:<recon-pc>:5060", response=…, algorithm=MD5, qop=auth, nc=0000001c, cnonce=…, Expires 0 → 403 |
| 0.4 | callPriority VoIP first: 200 JSON (application/json) statusCode=1 subStatusCode=ok |
| 0.6 | stream: ? (108 B) |
| 0.7 | terminal: registerStatus (start) → false |
| 0.9 | stream: AccessControllerEvent 3/0x7a serialNo=5889 (586 B) |
| 1.1 | ← REGISTER 1001, Expires 900, Contact `"recon" <sip:1001@<device>:5060>`, User-Agent `YATE/5.5.0` → 401 |
| 1.2 | ← REGISTER with Digest username="1001", realm="reflex-recon", nonce=…, uri="sip:<recon-pc>:5060", response=…, algorithm=MD5, qop=auth, nc=0000001d, cnonce=…, Expires 900 → 200 |
| 1.2 | stream: AccessControllerEvent 3/0x79 serialNo=5890 (586 B) |
| 3 | stream: AccessControllerEvent 2/0x961 serialNo=5891 (586 B) |
| 5.7 | terminal: registerStatus false → true |
| 30.9 | stream: voiceTalkEvent (456 B) cmdType=request target={"communityNumber":"0","unitType":"center","callType":"voice"} |
| 31 | stream: AccessControllerEvent 5/0x33 serialNo=5892 (564 B) |
| 95.5 | stream: voiceTalkEvent (455 B) cmdType=cancel target={"communityNumber":"0","unitType":"center","callType":"voice"} |
| 106.8 | callPriority restored: 200 JSON (application/json) statusCode=1 subStatusCode=ok |

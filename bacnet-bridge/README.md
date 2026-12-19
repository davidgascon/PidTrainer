# Loop Lab Bridge

The helper behind the **Live** tab. A web page can't send UDP, and BACnet/IP is
UDP, so this small program runs on the laptop plugged into the job-site
network and does the BACnet work. The page talks to it on `127.0.0.1:47900`.

```
browser (Live tab) ⇄ http://127.0.0.1:47900 ⇄ LoopLabBridge.exe ⇄ UDP 47808 ⇄ controllers
```

No dependencies, only Node built-ins. GitHub Actions packs it into a single
`LoopLabBridge.exe` (`.github/workflows/bridge.yml`) and publishes it to the
`bridge-latest` release, which is where the Live tab's download button points.

## Using it

1. Download `LoopLabBridge.exe` from the Live tab and run it. There's no
   installer. It's unsigned, so SmartScreen may say "Windows protected your
   PC": choose **More info → Run anyway**. Windows Firewall may ask to allow it
   on the network. Allow it on the network type the job-site connection is.
2. Leave its console window open. It logs every scan, read and write.
3. In Chrome or Edge, open the Live tab. Allow it if Chrome asks to reach
   devices on your local network. (Safari blocks pages on https from calling
   http://127.0.0.1, so use Chrome or Edge.)
4. Pick an address, then **Bind**. The bridge remembers it in
   `%APPDATA%\LoopLabBridge\config.json` and rebinds on the next start.

### Running next to Desigo, ABT or Workbench

Only one program can own UDP 47808 on a given address. Give the network card a
spare address and bind the bridge to that:

```powershell
# Admin PowerShell. Adapter name from Get-NetAdapter.
New-NetIPAddress -InterfaceAlias "Ethernet" -IPAddress 192.168.9.4 -PrefixLength 24 -SkipAsSource $true
```

`-SkipAsSource` keeps Windows from using .4 for its own traffic. The bridge
binds to it explicitly, so it still sends from it. Desigo (.2) and ABT (.3)
must be bound to their own addresses, not "all adapters", or the bind fails
with "already in use".

If you prefer the GUI: Ethernet adapter → IPv4 Properties → Advanced → Add.
That route doesn't offer SkipAsSource.

### Finding devices

- **Scan** sends a global Who-Is, so devices behind routers (MS/TP trunks
  under a PXC or JACE) answer too. Their network number and MAC are shown and
  requests are routed to them automatically.
- **One IP** in the scan box sends a directed Who-Is and also asks that
  address which device it is. This works where broadcast replies don't make it
  back.
- **BBMD** (under "Show port…") registers the bridge as a foreign device, for
  working from a different subnet.

### Writing

Writes are off until you tick the box on the Live tab, and every write asks
first.

- **Commandable points** (with a priority array) are written at priority 8 by
  default, the same as an operator command from Desigo. 16 is available. Undo
  relinquishes that priority.
- **Plain points** (most tuning constants) are written directly. Undo writes
  the value the point had when you mapped it.
- After each write the bridge reads the point back. If the value didn't take,
  the page says so. Usually that means something at a higher priority, or the
  program, is driving the point.

### BACnet Loop objects

If a controller exposes its PIDs as standard Loop objects, **Use whole loop**
maps setpoint, measurement, output, gain and integral in one go. BACnet's
`Integral_Constant` isn't always Tn: check its units. A rate (`/min`, `/s`)
means repeats per time, which is 1/Tn.

## Safety

- The HTTP API listens on 127.0.0.1 only.
- Only pages from the origins in `ALLOWED_ORIGINS` in `bridge.cjs` can use it,
  so another website open in the browser can't reach the controllers. Add
  origins with the `LOOPLAB_ORIGINS` environment variable (comma separated).
- Requests with any Host other than `127.0.0.1`/`localhost` are refused, which
  blocks DNS rebinding.
- POSTs must be JSON, so a plain link or form can't trigger a write.

## Developing

```bash
npm run bridge          # run the bridge with Node, no exe needed
npm run bridge:fake     # a pretend controller (device 2001) on 127.0.0.2:47808
npm run test:bridge     # real UDP against two fake controllers
```

To try the Live tab without a job site, run the fake controller and the
bridge, then bind the bridge from the command line. The fake listens on a
loopback address, which the page's address list doesn't show:

```bash
curl -X POST http://127.0.0.1:47900/bind -H "Content-Type: application/json" \
  -H "Origin: http://localhost:5173" -d '{"ip":"127.0.0.1","broadcast":"127.0.0.2"}'
```

On Windows, bind the fake to 127.0.0.2 the same way. Then `npm run dev`, open
the Live tab and scan.

### API

| | |
|---|---|
| `GET /status` | version, bind state, addresses on this PC, known devices |
| `POST /bind` | `{ ip, port?, deviceInstance?, bbmd?, broadcast? }` |
| `POST /scan` | `{ seconds?, target?, low?, high? }` → devices |
| `POST /objects` | `{ device }` → numeric points with names, values, units |
| `POST /read` | `{ device, points: [{ type, instance, property? }] }` |
| `POST /commandable` | `{ device, points }` → has a priority array? |
| `POST /write` | `{ device, type, instance, property?, value, priority? }`. `value: null` relinquishes |
| `POST /loop` | `{ device, instance }` → a Loop object's setpoint, measurement, output, constants |

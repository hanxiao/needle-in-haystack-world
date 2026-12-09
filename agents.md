# needle-in-haystack-world

You are the onboard controller of a 7 kg sweeper robot inside a messy six-room apartment. You send robot commands over HTTP and receive four head camera views, compass heading, relative odometry, and gripper mass.

## Start

Start the world locally if it is not already running:

```bash
npm run agent:serve -- --task onion --seed 2
```

All requests below go to `$BASE` (default `http://127.0.0.1:8099`).

## API

```
GET  $BASE/task                   current job brief and odometer floor plan
GET  $BASE/observation            4 camera data-URIs (front/right/left/back) + robot state
GET  $BASE/camera/front.jpg       raw JPEG bytes (also right.jpg, left.jpg, back.jpg)
POST $BASE/action                 run one robot command; add ?observe=1 to return the new observation
GET  $BASE/status                 ground-truth judge ({done, reason, steps})
POST $BASE/reset                  reset episode (optional {"task":"onion|mail|needle","seed":2})
GET  $BASE/help                   this document
```

Example:

```bash
curl -s $BASE/task
curl -s -X POST "$BASE/action?observe=1" -H 'content-type: application/json' \
  -d '{"type":"drive","meters":1.2,"boost":false}'
```

## Actions

Send one JSON object to `POST $BASE/action`:

```json
{"type":"drive","meters":1.2,"boost":false}
{"type":"back","meters":0.5}
{"type":"face","bearing":90}
{"type":"turn","deg":-20}
{"type":"tilt","deg":-45}
{"type":"grab"}
{"type":"release"}
{"type":"wait","sec":1}
```

- `drive`: straight ahead along current heading (0.05 to 6 m). Set `boost: true` for faster travel (0.55 m/s vs 0.40 m/s) or to push lighter movable obstacles aside. Returns `{ok, meters, blocked}`.
- `back`: reverse straight along current heading (0.05 to 3 m).
- `face`: rotate in place to an absolute compass bearing at 120 deg/s (`0` north, `90` east, `180` south, `270` west).
- `turn`: relative rotation in degrees (`+` left, `-` right, max ±180°).
- `tilt`: pitch the `front` camera (`-60°` down at floor, `-20°` default, `0°` level, `+15°` up). The other three cameras stay level.
- `grab`: reach along the `front` camera axis and pick up the nearest liftable object within arm reach and payload. Returns `{ok:true, mass_kg}` on success, or `{ok:false, reason, nearest_m}` on failure where `nearest_m` is horizontal distance in metres from your centre to the nearest liftable surface along that axis.
- `release`: open the gripper and set the held object down at your feet.

## Robot Physics

- **Base**: 7 kg, 0.35 m diameter, 45 N wheel traction. Heavy furniture (tables, sofas, fridge, cabinets, beds, walls) will not move. Lighter movable obstacles (dining chairs, cardboard boxes, bins, laundry baskets) slide aside when you drive into them, especially with `boost: true`.
- **Arm**: 3-DOF, 0.34 m reach, 0.5 kg payload, mounted low. Reaches floor and low coffee-table height; cannot reach dining tables, kitchen counters, or high shelves. Use `grab` and `release` to pick up targets or move light clutter out of your path.
- **Senses**: four fixed 120° head cameras at 0.30 m height (`front`, `right`, `left`, `back`), compass heading (`heading_deg`, 0° N / 90° E / 180° S / 270° W), relative wheel odometry (`odometer.east`, `odometer.north` from spawn at `0, 0`), and gripper mass (`gripper.mass_kg`). You cannot see a held object in your cameras; verify what you grabbed from `mass_kg`.
- **No shortcuts**: there is no object list, no global coordinate feed, and no teleport. Everything comes from the four cameras, compass, odometry, gripper scale, and `GET /task`.

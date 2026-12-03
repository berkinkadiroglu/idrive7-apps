# Cluster Gauges

Boost, ignition timing, AFR, lambda, intake air temperature (IAT), EGT and oil temperature as a small card
**on the instrument cluster**, over BMW's own gauges. Written for a G20 M340i (B58, iDrive 7, Live Cockpit
Professional). The centre screen shows the same values large, where each comes from, and what the cluster
card is doing.

**Not yet tested on a car.** The cluster drawing uses the same service and the same kind of layer as Redline's
HUD (a picture, no shaders), and the readings use the same read-only DME reads as M Vitals and Live Data, but
this app as a whole has only run in the preview and against a stand-in renderer.

## What you need

- The apps installed as usual (this repository's kit).
- **cluster-render**, the service that draws apps' layers on the cluster and the HUD. It comes with the
  [MGU Store](https://github.com/robertnisipeanu/mgu-store): install the Store once with root's SSH key,
  then on the car open Store and install **Cluster renderer** (from the `idrive-apps` source). Without it the
  app still runs on the centre screen and the cluster stays as it is.

## Where each value comes from

All from the engine unit (DME, address 0x12), read only (UDS service 22, `kit/readonly-diag`), with the
identifiers and scalings of the B58's catalog (`apps/live_data/builtin/DME8FF_R.json`). Each is asked on its
own first; those that answer are then read together. Boost, timing and lambda 4 times a second, the rest once a
second, only while the car is awake.

| Value | Identifier | Notes |
|---|---|---|
| Boost | 4205 minus 4201 | pressure before the throttle minus outside air pressure, in bar or psi. Else 580B (as M Vitals) |
| Timing | 59FA | the actual ignition angle, degrees crank. Else 4A49, cylinder 1's |
| Lambda | 5889 | actual lambda, bank 1. Else 5640 |
| AFR | (from lambda) | lambda x the fuel's stoichiometric ratio (setting *Fuel*: petrol 14.7 ... E85 9.8). Not a second sensor |
| IAT | 580F | else 59D4 |
| EGT | 579B | **calculated by the DME, not measured**: the B58 has no exhaust gas temperature sensor. Else 582F (after the catalyst, also a model) |
| Oil | car signal | `CDS.statusEngineTemperature`, as Warm-Up. Else DME 4402 |

A refused identifier is dropped and the next one tried; the app log (`cluster_gauges.log`) names what answered.

## Settings

| Setting | Default | |
|---|---|---|
| Show on cluster | On | Off, On, or **Test frame**: sample values in every colour with a cyan frame, to place the card |
| Draw on | Instrument cluster | or the head-up display |
| Position on the cluster | Bottom centre | top centre, middle, bottom left, bottom right; then *Move right / left*, *Move down / up* (px) and *Size* |
| Card background | Dark box | or see-through |
| Show ... | all on | one switch per value. Up to four make one row, more make two |
| Boost unit | bar | or psi |
| Fuel (AFR = lambda x this) | Petrol 14.7 | E10, E30, E40, E50, E85 |
| Lean warning under boost at lambda | 0.95 | AFR and lambda turn amber at this lambda (red 0.05 above) while boost is over 0.3 bar |
| EGT from | Auto | the manifold / engine-out model or the after-cat model |
| EGT / IAT / Oil bands | 900 / 980, 50 / 65, cold under 80, 125 / 135 °C | amber / red |

## How it draws on the cluster

- One image layer on cluster-render's `panel` target (iDrive 7: the whole 1920x720 cluster, over the gauges),
  class `overlay`. While it shows, the cluster takes BMW's media widget off screen (cluster-render README).
- Only the 50x31 tiles that changed are sent, at most 4 times a second (about 12 KB when one value changes).
- Hidden when the car stops sending (engine off); cluster-render then frees the slot after 3 s.
- Warnings and Check Control messages take the cluster as usual: cluster-render steps aside for them.
- No shaders: a heavy shader once restarted a G21's cluster (Redline README, "HUD drawing").

## Build and install

```sh
python3 kit/tools/build.py cluster_gauges      # needs the SDK extracted from your car, as for every app
python3 kit/tools/make_kit.py                  # all apps, this one included
```

then `deploy\push-to-car.ps1 install -Key <...\data\enrollments\<VIN>\id_rsa>` as usual. Try it without the
car: `node kit/tools/emu.js cluster_gauges`.

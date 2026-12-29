use super::*;
use maxminddb::Reader;
use std::{net::IpAddr, time::SystemTime};
const LIMIT: u64 = 128 << 20;
const DAY: u64 = 86400;
const URL: &str =
    "https://raw.githubusercontent.com/P3TERX/GeoLite.mmdb/download/GeoLite2-City.mmdb";
const INVALID: &str = "GEOIP_UNAVAILABLE";

fn expired(epoch: u64, now: u64) -> bool {
    now.saturating_sub(epoch) >= 30 * DAY
}
fn record(data: &[u8], ip: Option<IpAddr>, now: u64) -> Result<(u64, Value)> {
    let db = Reader::from_source(data).map_err(|_| INVALID)?;
    let m = &db.metadata;
    if m.binary_format_major_version != 2
        || m.ip_version != 6
        || m.node_count < 1_000_000
        || m.database_type != "GeoLite2-City"
        || m.build_epoch > now + DAY
        || expired(m.build_epoch, now)
    {
        return Err(INVALID.into());
    }
    let Some(ip) = ip else {
        return Ok((m.build_epoch, Value::Null));
    };
    let raw: Value = db.lookup(ip).map_err(|_| INVALID)?;
    Ok((m.build_epoch, fields(&raw)?))
}
fn fields(raw: &Value) -> Result<Value> {
    let country = raw["country"]["iso_code"]
        .as_str()
        .filter(|s| s.len() == 2 && s.bytes().all(|b| b.is_ascii_uppercase()))
        .ok_or(INVALID)?;
    let mut result = json!({"countryCode":country});
    let loc = &raw["location"];
    if let Some(zone) = loc.get("time_zone") {
        result["timezone"] = json!(zone.as_str().filter(|z| !z.is_empty()).ok_or(INVALID)?)
    }
    if ["latitude", "longitude", "accuracy_radius"]
        .iter()
        .any(|k| loc.get(k).is_some())
    {
        let lat = loc["latitude"]
            .as_f64()
            .filter(|n| n.abs() <= 90.)
            .ok_or(INVALID)?;
        let lon = loc["longitude"]
            .as_f64()
            .filter(|n| n.abs() <= 180.)
            .ok_or(INVALID)?;
        let radius = loc["accuracy_radius"]
            .as_f64()
            .filter(|n| (0.0..=40075.).contains(n))
            .ok_or(INVALID)?;
        result["position"] = json!({"latitude":lat,"longitude":lon,"accuracy":radius*1000.});
    }
    Ok(result)
}
use std::sync::atomic::{AtomicUsize, Ordering};
static REFRESHES: AtomicUsize = AtomicUsize::new(0);
pub fn busy() -> bool {
    REFRESHES.load(Ordering::Acquire) > 0
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Schedule {
    next: u64,
    failures: u32,
    epoch: u64,
    validator: Option<String>,
}
impl Schedule {
    fn read(dir: &Path) -> Self {
        let file = dir.join(".refresh.json");
        if safe_file(&file) && file.metadata().is_ok_and(|m| m.len() <= 1024) {
            if let Ok(data) = fs::read(&file) {
                return serde_json::from_slice(&data).unwrap_or_default();
            }
        }
        Self::default()
    }
    fn persist(&self, dir: &Path) -> Result<()> {
        let stage = Stage::new(dir)?;
        let path = stage.0.join("schedule");
        fs::write(&path, serde_json::to_vec(self).map_err(err)?).map_err(err)?;
        fs::rename(path, dir.join(".refresh.json")).map_err(err)
    }
    fn defer(&mut self, now: u64) {
        self.next = now + (900u64 << self.failures.min(5)).min(6 * 3600);
        self.failures = self.failures.saturating_add(1);
    }
    fn due(&self, now: u64) -> bool {
        self.next <= now || self.next > now + DAY
    }
}

fn clock() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(err)?
        .as_secs())
}

fn cached(file: &Path, ip: Option<IpAddr>, now: u64) -> Option<(u64, Value)> {
    if !safe_file(file) || !(65..=LIMIT + 64).contains(&file.metadata().ok()?.len()) {
        return None;
    }
    let data = fs::read(file).ok()?;
    if data.len() <= 64 || hex::encode(Sha256::digest(&data[64..])).as_bytes() != &data[..64] {
        return None;
    }
    record(&data[64..], ip, now).ok()
}

static ACTIVE: Mutex<Option<PathBuf>> = Mutex::new(None);

pub(super) fn tick() {
    tick_from(URL);
}
fn tick_from(url: &str) {
    let url = url.to_owned();
    let Some(dir) = ACTIVE.lock().unwrap().clone() else {
        return;
    };
    if busy() {
        return;
    }
    tokio::task::spawn_blocking(move || {
        if !dir.is_dir() || !clock().is_ok_and(|now| Schedule::read(&dir).due(now)) {
            return;
        }
        if REFRESHES
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let _reset = Reset;
        let (quiet, _rx) = watch::channel(Update::Progress("checking", 0, 0));
        let _ = refresh(&dir, None, &quiet, &url);
    });
}
struct Reset;
impl Drop for Reset {
    fn drop(&mut self) {
        REFRESHES.store(0, Ordering::Release);
    }
}

pub fn lookup(p: &Value, tx: &Flight) -> Result<Value> {
    let dir = root(p)?.join("geoip");
    let result = lookup_from(p, tx, URL);
    // Remember only the last active cache directory, never the user's IP.
    *ACTIVE.lock().unwrap() = Some(dir);
    result
}

fn lookup_from(p: &Value, tx: &Flight, url: &str) -> Result<Value> {
    let ip = Some(
        p["ip"]
            .as_str()
            .ok_or(INVALID)?
            .parse::<IpAddr>()
            .map_err(|_| INVALID)?,
    );
    let dir = root(p)?.join("geoip");
    directory(&dir)?;
    let file = dir.join("GeoLite2-City.cache");
    let now = clock()?;
    // Reading a verified snapshot must never queue behind a network refresh.
    if let Some((epoch, fields)) = cached(&file, ip, now) {
        let state = Schedule::read(&dir);
        if (state.epoch != epoch || state.due(now))
            && REFRESHES
                .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        {
            let url = url.to_owned();
            tokio::task::spawn_blocking(move || {
                let _reset = Reset;
                let (quiet, _rx) = watch::channel(Update::Progress("checking", 0, 0));
                let _ = refresh(&dir, ip, &quiet, &url);
            });
        }
        return Ok(fields);
    }
    refresh(&dir, ip, tx, url)
}

fn refresh(dir: &Path, ip: Option<IpAddr>, tx: &Flight, url: &str) -> Result<Value> {
    report(tx, "waiting");
    let _guard = guard(&dir.join(".core.guard"))?;
    report(tx, "checking");
    let file = dir.join("GeoLite2-City.cache");
    let now = clock()?;
    let prior = cached(&file, ip, now);
    let mut state = Schedule::read(dir);
    if let Some((epoch, fields)) = &prior {
        if state.epoch == *epoch && !state.due(now) {
            return Ok(fields.clone());
        }
        if state.epoch != *epoch {
            state = Schedule {
                epoch: *epoch,
                ..Schedule::default()
            };
        }
    } else {
        if file.symlink_metadata().is_ok() && !safe_file(&file) {
            return Err(INVALID.into());
        }
        if safe_file(&file) && file.metadata().is_ok_and(|m| m.len() <= LIMIT + 64) {
            if let Ok(raw) = fs::read(&file) {
                if let Some(db) = raw.get(64..).and_then(|b| Reader::from_source(b).ok()) {
                    if expired(db.metadata.build_epoch, now) {
                        fs::remove_file(&file).map_err(err)?;
                    }
                }
            }
        }
        if state.epoch == 0 && state.failures > 0 && !state.due(now) {
            return Err(INVALID.into());
        }
        state.epoch = 0;
        state.validator = None;
    }
    let stage = Stage::new(dir)?;
    let part = dir.join(".city.part");
    let tmp = stage.0.join("city");
    let update = || -> Result<(u64, Value, Option<String>)> {
        let condition = state.validator.as_deref().filter(|v| valid_etag(v));
        let changed = Download {
            url,
            dest: &part,
            limit: LIMIT,
            tx,
            transfer: Some((0, 0)),
            geo: true,
            condition,
        }
        .run(360)?;
        if !changed {
            let (epoch, fields) = prior.as_ref().ok_or(INVALID)?;
            return Ok((*epoch, fields.clone(), state.validator.clone()));
        }
        fs::rename(&part, &tmp).map_err(err)?;
        report(tx, "verify");
        let data = fs::read(&tmp).map_err(err)?;
        let (epoch, fields) = record(&data, ip, clock()?)?;
        if prior.as_ref().is_some_and(|(last, _)| epoch < *last) {
            return Err(INVALID.into());
        }
        let mut out = fs::File::create(&tmp).map_err(err)?;
        out.write_all(hex::encode(Sha256::digest(&data)).as_bytes())
            .map_err(err)?;
        out.write_all(&data).map_err(err)?;
        out.sync_all().map_err(err)?;
        drop(out);
        fs::rename(tmp, &file).map_err(err)?;
        Ok((epoch, fields, etag(&part.with_extension("etag"))))
    };
    match update() {
        Ok((epoch, fields, validator)) => {
            Schedule {
                epoch,
                validator,
                next: clock()? + DAY,
                failures: 0,
            }
            .persist(dir)?;
            Ok(fields)
        }
        Err(_) => {
            state.defer(clock()?);
            state.persist(dir)?;
            prior.map(|(_, v)| v).ok_or(INVALID.into())
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    // A minimal synthetic MMDB. Both branches of the root point to the
    // same record; no real user addresses or vendor data are embedded.
    fn city(epoch: u64) -> Vec<u8> {
        let mut db = vec![0; 6_000_016];
        for i in [0, 3] {
            db[i..i + 3].copy_from_slice(&1_000_016u32.to_be_bytes()[1..]);
        }
        fn text(v: &mut Vec<u8>, s: &str) {
            v.push(0x40 + s.len() as u8);
            v.extend_from_slice(s.as_bytes());
        }
        db.push(0xe1);
        text(&mut db, "country");
        db.push(0xe1);
        text(&mut db, "iso_code");
        text(&mut db, "GB");
        db.extend_from_slice(b"\xab\xcd\xefMaxMind.com");
        db.push(0xe9);
        for (key, value) in [
            ("binary_format_major_version", 2),
            ("binary_format_minor_version", 0),
            ("ip_version", 6),
            ("record_size", 24),
        ] {
            text(&mut db, key);
            db.extend_from_slice(&[0xa1, value]);
        }
        text(&mut db, "build_epoch");
        db.extend_from_slice(&[8, 2]);
        db.extend_from_slice(&epoch.to_be_bytes());
        text(&mut db, "database_type");
        text(&mut db, "GeoLite2-City");
        text(&mut db, "node_count");
        db.push(0xc4);
        db.extend_from_slice(&1_000_000u32.to_be_bytes());
        text(&mut db, "languages");
        db.extend_from_slice(&[0, 4]);
        text(&mut db, "description");
        db.push(0xe0);
        db
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cached_lookup_does_not_wait_for_conditional_refresh() {
        let root = Stage::new(&std::env::temp_dir()).unwrap();
        let dir = root.0.join("geoip");
        directory(&dir).unwrap();
        let epoch = clock().unwrap() - DAY;
        let db = city(epoch);
        let file = dir.join("GeoLite2-City.cache");
        let mut data = hex::encode(Sha256::digest(&db)).into_bytes();
        data.extend_from_slice(&db);
        fs::write(&file, &data).unwrap();
        let ip = "192.0.2.1".parse().unwrap();
        assert_eq!(
            cached(&file, Some(ip), epoch + 30 * DAY - 1).unwrap().1["countryCode"],
            "GB"
        );
        assert!(cached(&file, Some(ip), epoch + 30 * DAY).is_none());
        Schedule {
            epoch,
            validator: Some("\"test-v1\"".into()),
            ..Schedule::default()
        }
        .persist(&dir)
        .unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/city", listener.local_addr().unwrap());
        let (tx, _rx) = watch::channel(Update::Progress("checking", 0, 0));
        let p = json!({"ip":"192.0.2.1","root":root.0});
        let (release, gate) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            listener.set_nonblocking(true).unwrap();
            let start = std::time::Instant::now();
            let mut conn = loop {
                if let Ok((c, _)) = listener.accept() {
                    break c;
                }
                assert!(start.elapsed().as_secs() < 10);
                std::thread::sleep(Duration::from_millis(10));
            };
            conn.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut buf = [0; 2048];
            let n = conn.read(&mut buf).unwrap();
            assert!(String::from_utf8_lossy(&buf[..n])
                .to_lowercase()
                .contains("if-none-match: \"test-v1\""));
            gate.recv_timeout(Duration::from_secs(5)).unwrap();
            conn.write_all(b"HTTP/1.1 304 Not Modified\r\nConnection: close\r\n\r\n")
                .unwrap();
        });
        assert_eq!(lookup_from(&p, &tx, &url).unwrap()["countryCode"], "GB");
        assert_eq!(lookup_from(&p, &tx, &url).unwrap()["countryCode"], "GB");
        release.send(()).unwrap();
        server.join().unwrap();
        for _ in 0..100 {
            if !busy() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!busy());
        assert!(Schedule::read(&dir).next >= epoch + 2 * DAY);
        assert_eq!(fs::read(&file).unwrap(), data);
        // Simulate a service still running at the next deadline, with no lookup IP.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/city", listener.local_addr().unwrap());
        let mut state = Schedule::read(&dir);
        state.next = 0;
        state.persist(&dir).unwrap();
        *ACTIVE.lock().unwrap() = Some(dir.clone());
        let server = std::thread::spawn(move || {
            let (mut c, _) = listener.accept().unwrap();
            let mut buf = [0; 2048];
            assert!(c.read(&mut buf).unwrap() > 0);
            c.write_all(b"HTTP/1.1 304 Not Modified\r\nConnection: close\r\n\r\n")
                .unwrap();
        });
        tick_from(&url);
        for _ in 0..150 {
            if Schedule::read(&dir).next > clock().unwrap() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(Schedule::read(&dir).next > clock().unwrap());
        server.join().unwrap();
        *ACTIVE.lock().unwrap() = None;
    }

    #[test]
    fn corrupt_transfer_reports_bytes_without_publishing() {
        let root = Stage::new(&std::env::temp_dir()).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/city", listener.local_addr().unwrap());
        let (tx, rx) = watch::channel(Update::Progress("checking", 0, 0));
        let server = std::thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            conn.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut req = [0u8; 1024];
            assert!(conn.read(&mut req).unwrap() > 0);
            conn.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 65536\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
            conn.write_all(&[0u8; 32768]).unwrap();
            let start = std::time::Instant::now();
            while !matches!(*rx.borrow(), Update::Progress("download", 1.., 0)) {
                assert!(start.elapsed() < Duration::from_secs(5));
                std::thread::sleep(Duration::from_millis(20));
            }
            conn.write_all(&[0u8; 32768]).unwrap();
        });
        let p = json!({"ip":"192.0.2.1","root":root.0});
        assert_eq!(lookup_from(&p, &tx, &url).unwrap_err(), INVALID);
        server.join().unwrap();
        assert!(!root.0.join("geoip/GeoLite2-City.cache").exists());
        assert!(matches!(*tx.borrow(), Update::Progress("verify", 0, 0)));
    }

    #[test]
    fn expiry_uses_build_epoch_even_after_recent_refresh() {
        let epoch = 1_700_000_000;
        assert!(!expired(epoch, epoch + 30 * DAY - 1));
        assert!(expired(epoch, epoch + 30 * DAY));
        let state = Schedule {
            epoch,
            next: epoch + DAY,
            ..Schedule::default()
        };
        assert!(!state.due(epoch + DAY - 1));
        assert!(state.due(epoch + DAY));
    }
    #[test]
    fn retry_is_bounded_and_persistent() {
        let root = Stage::new(&std::env::temp_dir()).unwrap();
        let mut schedule = Schedule::default();
        for wait in [900, 1800, 3600, 7200, 14400, 21600, 21600] {
            schedule.defer(1000);
            schedule.persist(&root.0).unwrap();
            schedule = Schedule::read(&root.0);
            assert!(!schedule.due(1000 + wait - 1));
            assert!(schedule.due(1000 + wait));
        }
    }

    #[test]
    fn require_real_country_and_complete_position() {
        assert!(fields(&json!({"registered_country":{"iso_code":"GB"}})).is_err());
        assert!(fields(&json!({"country":{"iso_code":"GB"},"location":{"latitude":1}})).is_err());
        let r=fields(&json!({"country":{"iso_code":"GB"},"location":{"latitude":1,"longitude":2,"accuracy_radius":3}})).unwrap();
        assert_eq!(r["position"]["accuracy"], 3000.);
    }
}

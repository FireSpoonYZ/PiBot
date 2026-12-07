//! GTK Wayland exposes surface-local coordinates. Only the compositor knows this toplevel's position.
use std::{io, time::Duration};

use serde_json::{json, Value};
use tauri::Emitter;
use tokio::{io::{AsyncBufReadExt, AsyncWriteExt, BufReader}, net::UnixStream, time::timeout};

use super::{PET_LABEL, REPOSITION_EVENT};

struct Socket(BufReader<UnixStream>);

impl Socket {
  async fn connect() -> io::Result<Self> {
    let path = std::env::var_os("NIRI_SOCKET").ok_or(io::ErrorKind::NotFound)?;
    Ok(Self(BufReader::new(UnixStream::connect(path).await?)))
  }

  async fn read(&mut self) -> io::Result<Value> {
    let mut line = String::new();
    self.0.read_line(&mut line).await?;
    Ok(serde_json::from_str(&line)?)
  }

  async fn request(&mut self, request: Value) -> io::Result<Value> {
    self.0.get_mut().write_all(format!("{request}\n").as_bytes()).await?;
    self.read().await?.get_mut("Ok").map(Value::take).ok_or_else(|| io::Error::other("niri rejected pet request"))
  }
}

fn our_pet(w: &Value) -> bool {
  w["pid"].as_u64() == Some(u64::from(std::process::id())) && w["app_id"] == "pibot" && w["title"] == "PiBot"
}

fn layout_position(layout: &Value) -> Option<(f64, f64)> {
  let pair = |v: &Value| Some((v[0].as_f64()?, v[1].as_f64()?));
  let tile = pair(&layout["tile_pos_in_workspace_view"])?;
  let offset = pair(&layout["window_offset_in_tile"]).unwrap_or((0.0, 0.0));
  Some((tile.0 + offset.0, tile.1 + offset.1))
}

pub(super) struct PetWindow {
  pub position: (f64, f64),
  pub size: (f64, f64),
  pub output_origin: (f64, f64),
  pub output_size: (f64, f64),
}

impl PetWindow {
  pub async fn read() -> Option<Self> {
    timeout(Duration::from_millis(200), async {
      let mut socket = Socket::connect().await.ok()?;
      let windows = socket.request(json!("Windows")).await.ok()?;
      let w = windows["Windows"].as_array()?.iter().find(|w| our_pet(w) && w["is_floating"] == true)?;
      let workspace = w["workspace_id"].as_u64()?;
      let spaces = socket.request(json!("Workspaces")).await.ok()?;
      let output = spaces["Workspaces"].as_array()?.iter().find(|s| s["id"].as_u64() == Some(workspace))?["output"].as_str()?;
      let outputs = socket.request(json!("Outputs")).await.ok()?;
      let screen = &outputs["Outputs"][output]["logical"];
      let layout = &w["layout"];
      let pair = |v: &Value| Some((v[0].as_f64()?, v[1].as_f64()?));
      let position = layout_position(layout)?;
      Some(Self {
        position,
        size: pair(&layout["window_size"])?,
        output_origin: (screen["x"].as_f64()?, screen["y"].as_f64()?),
        output_size: (screen["width"].as_f64()?, screen["height"].as_f64()?),
      })
    }).await.ok().flatten()
  }
}

// There is no GTK Moved event for Wayland toplevels. Listen, don't poll the user's desktop.
pub(super) async fn watch_moves(app: tauri::AppHandle) -> io::Result<()> {
  let mut socket = Socket::connect().await?;
  socket.request(json!("EventStream")).await?;
  let mut id = None;
  let mut workspace = None;
  let mut last_position = None;
  loop {
    let event = socket.read().await?;
    let snapshot = event["WindowsChanged"]["windows"].as_array();
    let opened = &event["WindowOpenedOrChanged"]["window"];
    let window = snapshot.and_then(|windows| windows.iter().find(|w| our_pet(w)))
      .or_else(|| our_pet(opened).then_some(opened));
    let mut layout = None;
    if let Some(window) = window {
      id = window["id"].as_u64();
      workspace = window["workspace_id"].as_u64();
      layout = Some(&window["layout"]);
    } else if let (Some(id), Some(changes)) = (id, event["WindowLayoutsChanged"]["changes"].as_array()) {
      layout = changes.iter().find(|change| change[0].as_u64() == Some(id)).map(|change| &change[1]);
    }
    let mut changed = workspace.is_some() && event.get("WorkspacesChanged").is_some();
    if let Some(layout) = layout {
      // Moving windows temporarily have neither a workspace nor a position. Re-place panels on drop only.
      let next = workspace.zip(layout_position(layout));
      changed |= next.is_some() && next != last_position && snapshot.is_none();
      last_position = next;
    }
    if changed { let _ = app.emit_to(PET_LABEL, REPOSITION_EVENT, ()); }
  }
}

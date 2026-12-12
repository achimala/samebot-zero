use super::*;
use image::{
    Delay, Frame, RgbaImage,
    codecs::gif::{GifEncoder, Repeat},
    imageops,
};
use tokio::{fs, process::Command};

#[derive(Copy, Clone)]
pub(super) struct Gif {
    frames: u32,
    fps: u32,
    delay: u32,
}
impl Gif {
    pub fn new(data: &Value) -> Self {
        Self {
            fps: opt(data, "fps").as_u64().unwrap_or(12).clamp(1, 20) as u32,
            frames: opt(data, "frames").as_u64().unwrap_or(25).clamp(2, 60) as u32,
            delay: opt(data, "loop_delay").as_u64().unwrap_or_default().min(30) as u32,
        }
    }
    pub fn seconds(self) -> u32 {
        self.frames.div_ceil(self.fps).clamp(3, 15)
    }
    fn delay_ms(self, last: bool) -> u32 {
        (1000 + self.fps / 2) / self.fps * (1 + if last { self.delay } else { 0 })
    }
    pub async fn encode(
        mut self,
        video: Vec<u8>,
        transparent: bool,
        emoji: bool,
    ) -> Result<Vec<u8>> {
        let dir = tempfile::tempdir()?;
        fs::write(dir.path().join("input.mp4"), video).await?;
        let size = if emoji { 128 } else { 512 };
        let finish = if transparent {
            "colorkey=0xFF00FF:0.35:0.08,format=rgba".to_string()
        } else {
            format!("scale={size}:-2")
        };
        // ffmpeg's fps filter samples at playback speed, stops at EOF, and never
        // spreads the requested frames over the full clip. A sub-frame clip gets one.
        let mut files = vec![];
        for filter in [format!("fps={}:round=down,{finish}", self.fps), finish] {
            let status = tokio::time::timeout(
                Duration::from_secs(40),
                Command::new("ffmpeg")
                    .kill_on_drop(true)
                    .current_dir(dir.path())
                    .args([
                        "-nostdin",
                        "-v",
                        "error",
                        "-y",
                        "-i",
                        "input.mp4",
                        "-vf",
                        &filter,
                        "-frames:v",
                        &self.frames.to_string(),
                        "frame-%03d.png",
                    ])
                    .status(),
            )
            .await??;
            ensure!(status.success(), "GIF frame extraction failed");
            for index in 1..=self.frames {
                let path = dir.path().join(format!("frame-{index:03}.png"));
                if !path.exists() {
                    break;
                }
                files.push(path);
            }
            if !files.is_empty() {
                break;
            }
            self.frames = 1;
        }
        ensure!(!files.is_empty(), "video has no frames");
        tokio::task::spawn_blocking(move || {
            let _directory = dir;
            let mut frames = files
                .into_iter()
                .map(|path| Ok(image::open(path)?.into_rgba8()))
                .collect::<Result<Vec<_>>>()?;
            if transparent {
                let (w, h) = frames[0].dimensions();
                let bounds = bounds(&frames, |p| p[3] >= 128).unwrap_or((0, 0, w, h));
                let crop = square(bounds, 0.0);
                for frame in &mut frames {
                    *frame = crop_square(frame, crop, size)
                }
            }
            for size in [size, 96, 64] {
                let bytes = self.render(&frames, size)?;
                if !emoji || bytes.len() <= 256 * 1024 {
                    return Ok(bytes);
                }
            }
            anyhow::bail!("animation too large")
        })
        .await?
    }
    fn render(self, frames: &[RgbaImage], size: u32) -> Result<Vec<u8>> {
        let mut bytes = vec![];
        let mut encoder = GifEncoder::new_with_speed(&mut bytes, 10);
        encoder.set_repeat(Repeat::Infinite)?;
        for (i, frame) in frames.iter().enumerate() {
            let mut pixels = if frame.width() > size {
                let height = (frame.height() * size).div_ceil(frame.width());
                imageops::resize(frame, size, height, imageops::FilterType::Lanczos3)
            } else {
                frame.clone()
            };
            for pixel in pixels.pixels_mut() {
                pixel[3] = if pixel[3] < 128 { 0 } else { 255 }
            }
            let ms = self.delay_ms(i + 1 == frames.len());
            encoder.encode_frame(Frame::from_parts(
                pixels,
                0,
                0,
                // GIF delays are centiseconds. Match the original encoder's rounding.
                Delay::from_numer_denom_ms((ms + 5) / 10 * 10, 1),
            ))?;
        }
        drop(encoder);
        Ok(bytes)
    }
}

type Bounds = (u32, u32, u32, u32);
fn bounds(frames: &[RgbaImage], visible: impl Fn(&image::Rgba<u8>) -> bool) -> Option<Bounds> {
    let (mut left, mut top, mut right, mut bottom) = (u32::MAX, u32::MAX, 0, 0);
    for frame in frames {
        for (x, y, p) in frame.enumerate_pixels() {
            if visible(p) {
                left = left.min(x);
                top = top.min(y);
                right = right.max(x);
                bottom = bottom.max(y);
            }
        }
    }
    (left != u32::MAX).then(|| (left, top, right - left + 1, bottom - top + 1))
}
fn square((x, y, w, h): Bounds, margin: f64) -> (i64, i64, u32) {
    let side = (f64::from(w.max(h)) * (1.0 + 2.0 * margin)).ceil() as u32;
    let center = |at: u32, len: u32| i64::from(at) - (i64::from(side) - i64::from(len)) / 2;
    (center(x, w), center(y, h), side)
}
fn crop_square(frame: &RgbaImage, (x, y, side): (i64, i64, u32), size: u32) -> RgbaImage {
    let mut square = RgbaImage::new(side, side);
    imageops::replace(&mut square, frame, -x, -y);
    imageops::resize(&square, size, size, imageops::FilterType::Lanczos3)
}
pub(super) fn emoji(bytes: &[u8]) -> Result<Vec<u8>> {
    let rgba = image::load_from_memory(bytes)?.into_rgba8();
    let background = rgba.get_pixel(0, 0);
    let transparent = rgba.pixels().any(|p| p[3] < 16);
    if !transparent {
        log(40, "Emoji came back without transparency", json!({}))
    }
    let visible = |p: &image::Rgba<u8>| {
        if transparent {
            p[3] >= 16
        } else {
            (0..3).any(|i| p[i].abs_diff(background[i]) > 10)
        }
    };
    let (w, h) = rgba.dimensions();
    let (x, y, w, h) = bounds(std::slice::from_ref(&rgba), visible).unwrap_or((0, 0, w, h));
    let trimmed = image::DynamicImage::ImageRgba8(rgba).crop_imm(x, y, w, h);
    let mut png = Cursor::new(Vec::new());
    trimmed
        .resize(w.min(256), h.min(256), imageops::FilterType::Lanczos3)
        .write_to(&mut png, image::ImageFormat::Png)?;
    Ok(png.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{AnimationDecoder, Rgba, codecs::gif::GifDecoder};

    fn timing(frames: u32, fps: u32, delay: u32) -> Gif {
        Gif { frames, fps, delay }
    }
    #[test]
    fn video_durations_and_loop_delay() {
        assert_eq!(timing(25, 12, 0).seconds(), 3);
        assert_eq!(timing(25, 5, 0).seconds(), 5);
        assert_eq!(timing(48, 1, 0).seconds(), 15);
        for (frames, fps) in [(9, 5), (16, 8), (25, 12), (40, 20)] {
            let gif = timing(frames, fps, 0);
            let span = f64::from(frames) / f64::from(fps);
            assert!((f64::from(gif.delay_ms(false) * frames) / 1000.0 - span).abs() < 0.01)
        }
        for delay in [0, 4] {
            let gif = timing(3, 10, delay);
            assert_eq!(
                [false, false, true].map(|last| gif.delay_ms(last)),
                [100, 100, 100 * (1 + delay)]
            );
        }
    }
    #[test]
    fn crop_covers_all_frames_and_pads_edges() {
        let mut frames = [RgbaImage::new(20, 10), RgbaImage::new(20, 10)];
        let visible = |p: &Rgba<u8>| p[3] >= 128;
        assert_eq!(bounds(&frames, visible), None);
        frames[0].put_pixel(5, 2, Rgba([0, 0, 0, 255]));
        frames[1].put_pixel(12, 7, Rgba([0, 0, 0, 255]));
        assert_eq!(bounds(&frames, visible), Some((5, 2, 8, 6)));
        assert_eq!(square((100, 50, 50, 25), 0.0), (100, 38, 50));
        assert_eq!(square((0, 0, 100, 100), 0.0), (0, 0, 100));
        assert_eq!(square((0, 0, 100, 100), 0.04).2, 108);
    }
    fn encode(img: RgbaImage, format: image::ImageFormat) -> Vec<u8> {
        let mut buf = Cursor::new(vec![]);
        img.write_to(&mut buf, format).unwrap();
        buf.into_inner()
    }
    #[test]
    fn trim_native_and_opaque_emoji_without_enlarging() {
        for alpha in [0, 255] {
            let mut frame = RgbaImage::from_pixel(64, 64, Rgba([250, 250, 250, alpha]));
            assert_eq!(frame.pixels().any(|p| p[3] < 16), alpha == 0);
            imageops::replace(
                &mut frame,
                &RgbaImage::from_pixel(16, 16, Rgba([0, 0, 255, 255])),
                24,
                24,
            );
            let out = emoji(&encode(frame, image::ImageFormat::Png)).unwrap();
            let rgba = image::load_from_memory(&out).unwrap().into_rgba8();
            assert_eq!(rgba.dimensions(), (16, 16));
            assert!(rgba.pixels().all(|p| p[3] == 255));
        }
    }
    #[test]
    fn still_passthrough_and_gif_first_frame() {
        let frame = RgbaImage::new(64, 64);
        let png = encode(frame.clone(), image::ImageFormat::Png);
        assert_eq!(image_input(&png).unwrap()["data"], STANDARD.encode(png));
        let gif = encode(frame, image::ImageFormat::Gif);
        let input = image_input(&gif).unwrap();
        assert_eq!(input["mime_type"], "image/png");
        assert_eq!(
            image::guess_format(&STANDARD.decode(s(&input, "data")).unwrap()).unwrap(),
            image::ImageFormat::Png
        );
    }

    async fn clip(duration: &str, filter: &str, gif: Gif, alpha: bool) -> Vec<Frame> {
        let output = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                &format!("color=c=magenta:s=320x180:r=24:d={duration}"),
                "-vf",
                filter,
                "-movflags",
                "frag_keyframe+empty_moov",
                "-f",
                "mp4",
                "pipe:1",
            ])
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let bytes = gif.encode(output.stdout, alpha, alpha).await.unwrap();
        GifDecoder::new(Cursor::new(bytes))
            .unwrap()
            .into_frames()
            .collect_frames()
            .unwrap()
    }
    #[tokio::test]
    async fn ffmpeg_playback_and_cropping() {
        // The Node launcher supplies ffmpeg. Some Rust-only environments do not.
        if Command::new("ffmpeg")
            .arg("-version")
            .output()
            .await
            .is_err()
        {
            return;
        }
        let plain = clip("8", "null", timing(10, 5, 0), false).await;
        assert_eq!(plain.len(), 10);
        assert!(
            plain
                .iter()
                .all(|frame| frame.delay().numer_denom_ms() == (200, 1))
        );
        assert_eq!(plain[0].buffer().dimensions(), (512, 288));
        assert!(plain[0].buffer().pixels().all(|p| p[3] == 255));
        let square = clip(
            "3",
            "drawbox=x=144:y=74:w=32:h=32:color=blue:t=fill",
            timing(4, 4, 2),
            true,
        )
        .await;
        assert_eq!(square[0].buffer().dimensions(), (128, 128));
        assert_eq!(
            square
                .iter()
                .map(|frame| frame.delay().numer_denom_ms().0)
                .collect::<Vec<_>>(),
            [250, 250, 250, 750]
        );
        assert!(square[0].buffer().pixels().filter(|p| p[3] >= 128).count() > 128 * 128 * 9 / 10);
        let tall = clip(
            "3",
            "drawbox=x=150:y=0:w=20:h=180:color=blue:t=fill",
            timing(2, 2, 0),
            true,
        )
        .await;
        assert_eq!(tall[0].buffer().dimensions(), (128, 128));
        assert_eq!(tall[0].buffer().get_pixel(0, 0)[3], 0);
        for (duration, fps, count) in [("8", 12, 25), ("2", 20, 25), ("1", 12, 12), ("0.01", 1, 1)]
        {
            assert_eq!(
                clip(duration, "null", timing(25, fps, 0), true).await.len(),
                count
            );
        }
    }
}

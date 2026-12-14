//! Gemini prompt contract. Keep instructions aligned with the pre-port image prompts.
use super::*;
const EDIT_INSTRUCTION: &str =
    "is the image to edit. Change it as the prompt below says and keep everything else the same.";
const ANIMATE_INSTRUCTION: &str = "is the starting image. Animate it as the prompt below says.";
const LIKENESS_INSTRUCTION: &str = "Use reference images only to guide subject likeness, facial features and appearance. Generate a completely new original image. Never paste, composite, collage, overlay or include the reference photos themselves in the output. Do not copy their exact pose, expression, framing, background or composition.";
const EMOJI_INSTRUCTION: &str = "This is a Discord emoji: it will be shown very small, so keep it bold and clear, with no fine detail or small text.";
const ANIMATION_INSTRUCTION: &str = "In a single unbroken scene with no scene cuts. Smooth continuous animation that loops cleanly as a GIF. No dialogue. No sound effects.";
const VIDEO_INSTRUCTION: &str = "In a single unbroken scene with no scene cuts. Smooth continuous animation. No dialogue. No sound effects.";
const TRANSPARENT_STILL_INSTRUCTION: &str =
    "Transparent background: just the subject, with no backdrop, frame or ground shadow.";
const TRANSPARENT_ANIMATION_INSTRUCTION: &str = "Solid bright magenta (#FF00FF) background wherever it should be transparent, and no magenta anywhere in the subject.";

pub(super) const MAX_IMAGES: usize = 14;
pub(super) type Photos = Vec<(String, Vec<Value>)>;

#[derive(Default)]
pub(super) struct Inputs {
    pub edit: Option<Value>,
    pub references: Vec<Value>,
    pub subjects: Photos,
}

fn label(first: usize, count: usize) -> String {
    if count == 1 {
        format!("Image {first}")
    } else {
        format!("Images {first}-{}", first + count - 1)
    }
}

impl Inputs {
    // Keep the edit base, then named photos, then as many recent chat images as fit.
    pub fn reference_slots(&mut self) -> usize {
        let mut left = MAX_IMAGES - usize::from(self.edit.is_some());
        self.subjects.retain_mut(|(_, photos)| {
            photos.truncate(left);
            left -= photos.len();
            !photos.is_empty()
        });
        left
    }

    pub fn parts(self, kind: MediaKind, prompt: &str, transparent: bool) -> Vec<Value> {
        let video = matches!(
            kind,
            MediaKind::Video | MediaKind::Gif | MediaKind::GifEmoji
        );
        let animation = kind.animated();
        let mut lines = Vec::new();
        let mut images = Vec::new();
        if let Some(edit) = self.edit {
            let instruction = if video {
                ANIMATE_INSTRUCTION
            } else {
                EDIT_INSTRUCTION
            };
            lines.push(format!("Image 1 {instruction}"));
            images.push(edit);
        }
        let likeness = !self.references.is_empty() || !self.subjects.is_empty();
        if !self.references.is_empty() {
            lines.push(format!(
                "{}: reference images",
                label(images.len() + 1, self.references.len())
            ));
            images.extend(self.references);
        }
        for (subject, photos) in self.subjects {
            lines.push(format!(
                "{}: likeness reference for {subject}",
                label(images.len() + 1, photos.len())
            ));
            images.extend(photos);
        }
        if likeness {
            lines.push(LIKENESS_INSTRUCTION.into())
        }
        if kind.emoji() {
            lines.push(EMOJI_INSTRUCTION.into())
        }
        if animation {
            lines.push(ANIMATION_INSTRUCTION.into())
        }
        if kind == MediaKind::Video {
            lines.push(VIDEO_INSTRUCTION.into())
        }
        if transparent {
            lines.push(
                if animation {
                    TRANSPARENT_ANIMATION_INSTRUCTION
                } else {
                    TRANSPARENT_STILL_INSTRUCTION
                }
                .into(),
            )
        }
        let text = if lines.is_empty() {
            prompt.to_string()
        } else {
            format!("{}\n\n{prompt}", lines.join("\n"))
        };
        images.insert(
            if video { images.len() } else { 0 },
            json!({"type":"text","text":text}),
        );
        images
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edit_and_subjects_leave_one_reference_slot() {
        let mut inputs = Inputs {
            edit: Some(json!("base")),
            subjects: ["cat", "dog", "fox", "bird"]
                .into_iter()
                .map(|name| (name.into(), vec![json!(name); 3]))
                .collect(),
            references: vec![],
        };
        assert_eq!(inputs.reference_slots(), 1);
        inputs.references.push(json!("sky"));
        let parts = inputs.parts(MediaKind::Img, "a picnic", false);
        let prompt = parts[0]["text"].as_str().unwrap();
        assert!(prompt.contains("Image 1 is the image to edit"));
        assert!(prompt.contains("Image 2: reference"));
        assert!(prompt.contains("Images 3-5: likeness reference for cat"));
        assert!(prompt.contains("Images 12-14: likeness reference for bird"));
        assert!(prompt.ends_with("a picnic"));
        assert_eq!(parts[1..=2], [json!("base"), json!("sky")]);
        assert_eq!(parts[3], "cat");
        assert_eq!(parts[14], "bird");
    }

    #[test]
    fn animation_starts_from_the_edit_image() {
        for kind in [MediaKind::Gif, MediaKind::Video] {
            let inputs = Inputs {
                edit: Some(json!("base")),
                ..Default::default()
            };
            let parts = inputs.parts(kind, "wave", false);
            assert_eq!(parts[0], "base");
            assert!(
                parts[1]["text"]
                    .as_str()
                    .unwrap()
                    .contains("starting image")
            );
        }
    }
}

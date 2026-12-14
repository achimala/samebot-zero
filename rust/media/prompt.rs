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
    fn plain_and_edit_prompts() {
        let plain = Inputs::default().parts(MediaKind::Img, "draw a cat", false);
        assert_eq!(plain, [json!({"type":"text","text":"draw a cat"})]);
        let edit = || Inputs {
            edit: Some(json!("base")),
            ..Inputs::default()
        };
        let still = edit().parts(MediaKind::Img, "make it sunset", false);
        assert_eq!(
            still[0]["text"],
            format!("Image 1 {EDIT_INSTRUCTION}\n\nmake it sunset")
        );
        for kind in [MediaKind::Gif, MediaKind::Video] {
            let video = edit().parts(kind, "wave", false);
            let prompt = video[1]["text"].as_str().unwrap();
            assert!(prompt.starts_with("Image 1 is the starting image"));
            assert!(!prompt.contains("is the image to edit"));
            assert_eq!(video[0], "base");
        }
    }
    #[test]
    fn labels_follow_actual_image_order() {
        assert_eq!(label(2, 1), "Image 2");
        assert_eq!(label(2, 3), "Images 2-4");
        let inputs = Inputs {
            references: vec![json!("a"), json!("b")],
            ..Inputs::default()
        };
        let parts = inputs.parts(MediaKind::Img, "draw a cat", false);
        assert_eq!(
            parts[0]["text"],
            format!("Images 1-2: reference images\n{LIKENESS_INSTRUCTION}\n\ndraw a cat")
        );
        assert_eq!(parts[1..], [json!("a"), json!("b")]);
        let inputs = Inputs {
            edit: Some(json!("base")),
            references: vec![],
            subjects: vec![
                ("tyrus".into(), vec![json!("t1"), json!("t2")]),
                ("anshu".into(), vec![json!("a1")]),
            ],
        };
        let parts = inputs.parts(MediaKind::Img, "a picnic", false);
        assert_eq!(
            parts[0]["text"],
            format!(
                "Image 1 {EDIT_INSTRUCTION}\nImages 2-3: likeness reference for tyrus\nImage 4: likeness reference for anshu\n{LIKENESS_INSTRUCTION}\n\na picnic"
            )
        );
        assert_eq!(
            parts[1..],
            [json!("base"), json!("t1"), json!("t2"), json!("a1")]
        );
    }
    #[test]
    fn emoji_and_animation_instructions() {
        for (kind, alpha, expected) in [
            (
                MediaKind::Emoji,
                true,
                format!("{EMOJI_INSTRUCTION}\n{TRANSPARENT_STILL_INSTRUCTION}"),
            ),
            (
                MediaKind::GifEmoji,
                true,
                format!(
                    "{EMOJI_INSTRUCTION}\n{ANIMATION_INSTRUCTION}\n{TRANSPARENT_ANIMATION_INSTRUCTION}"
                ),
            ),
            (MediaKind::Gif, false, ANIMATION_INSTRUCTION.into()),
            (MediaKind::Video, false, VIDEO_INSTRUCTION.into()),
        ] {
            let input = Inputs::default().parts(kind, "wave", alpha);
            assert_eq!(input[0]["text"], format!("{expected}\n\nwave"));
            assert_eq!(
                input[0]["text"].as_str().unwrap().contains("magenta"),
                kind == MediaKind::GifEmoji
            );
        }
    }
    #[test]
    fn image_budget_retains_base_subjects_and_newest_references() {
        let mut inputs = Inputs {
            edit: Some(json!("base")),
            subjects: vec![
                ("a".into(), vec![json!("a"); 9]),
                ("b".into(), vec![json!("b"); 3]),
            ],
            references: vec![],
        };
        let slots = inputs.reference_slots();
        assert_eq!(slots, 1);
        let refs = (0..5).map(|i| json!(i)).collect::<Vec<_>>();
        inputs.references = refs[refs.len() - slots..].to_vec();
        let parts = inputs.parts(MediaKind::Img, "caption", false);
        assert_eq!(parts.len(), 1 + MAX_IMAGES);
        assert_eq!(parts[2], 4);
        assert!(parts[0]["text"].as_str().unwrap().contains("Image 2: reference images\nImages 3-11: likeness reference for a\nImages 12-14: likeness reference for b"));
    }
}

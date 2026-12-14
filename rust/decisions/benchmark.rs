//! Synthetic cases only. No database, Discord or production transcripts.
use super::*;
use futures_util::stream;

#[derive(serde::Deserialize)]
struct Case {
    split: String,
    name: String,
    expected: bool,
    age: u32,
    starter: String,
    answer: String,
    author: String,
    parts: Vec<String>,
    text: String,
    // Frozen scores from three runs before threshold tuning. Never sent to Jev.
    scores: [f64; 3],
}

fn cases() -> impl Iterator<Item = Case> {
    include_str!("cases.jsonl")
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
}

impl Case {
    fn request(&self) -> Value {
        let Case {
            age,
            starter,
            answer,
            author,
            parts,
            text,
            ..
        } = self;
        let mut history = vec![
            (
                starter.clone(),
                "samebot can you help with this?".into(),
                f64::from(*age) + 11.,
            ),
            ("samebot".into(), answer.clone(), f64::from(*age)),
        ];
        for (i, part) in parts.iter().enumerate() {
            let (who, body) = part.split_once(':').unwrap_or((author, part));
            history.push((
                who.into(),
                body.into(),
                f64::from(*age) * (parts.len() - i) as f64 / (parts.len() + 1) as f64,
            ));
        }
        history.reverse();
        decision_request(&history, author, text, follow_up(&history, author, text))
    }
}

#[test]
fn replay_frozen_scores() {
    let mut names = std::collections::HashSet::new();
    let mut missed = 0;
    let mut interrupted = 0;
    for case in cases() {
        assert!(matches!(case.split.as_str(), "train" | "test"));
        let eligible = case.request()["questions"]["should_respond"].is_object();
        assert!(!case.expected || eligible, "{}", case.name);
        assert!(names.insert((case.split, case.name)));
        for score in case.scores {
            match (case.expected, eligible && score >= FOLLOW_UP_THRESHOLD) {
                (true, false) => missed += 1,
                (false, true) => interrupted += 1,
                _ => {}
            }
        }
    }
    assert_eq!(names.len(), 86);
    assert!(
        missed <= 1 && interrupted <= 7,
        "{missed} missed and {interrupted} interruptions"
    );
}

#[tokio::test]
#[ignore = "paid live OpenRouter evaluation"]
async fn live_jev() -> Result<()> {
    let split = required("JEV_SPLIT")?;
    let client = reqwest::Client::new();
    let rows = stream::iter(cases().filter(|c| c.split == split))
        .map(|case| {
            let client = &client;
            async move {
                let request = case.request();
                let score = if request["questions"]["should_respond"].is_null() {
                    0.
                } else {
                    live_score(client, &request).await?
                };
                println!("score {} {} {}", case.name, case.expected, score);
                Ok::<_, anyhow::Error>((case.expected, score))
            }
        })
        .buffer_unordered(4)
        .collect::<Vec<_>>()
        .await;
    let rows = rows.into_iter().collect::<Result<Vec<_>>>()?;
    ensure!(!rows.is_empty(), "choose train or test");
    for step in 6..=18 {
        let cutoff = step as f64 / 20.;
        let mut counts = [0; 4];
        for &(expected, score) in &rows {
            counts[2 * expected as usize + (score >= cutoff) as usize] += 1;
        }
        let [tn, fp, miss, hit] = counts;
        println!("{cutoff:.2}  hit {hit}  missed {miss}  quiet {tn}  interrupted {fp}");
    }
    Ok(())
}

async fn live_score(client: &reqwest::Client, request: &Value) -> Result<f64> {
    let result: Response = client
        .post("https://openrouter.ai/api/alpha/decisions")
        .bearer_auth(required("OPENROUTER_API_KEY")?)
        .json(request)
        .timeout(Duration::from_secs(20))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    result
        .answers
        .should_respond
        .map(|s| s.noul)
        .context("missing score")
}

// Old Jev fixtures. The weather case checked only that a decision was returned.
fn old_follow_ups() -> impl Iterator<Item = (Value, bool)> {
    [
        (
            "hello",
            5.,
            "hi there",
            3.,
            "what's the weather like?",
            false,
        ),
        (
            "hey samebot, I need help",
            10.,
            "hi alice, how can I help?",
            8.,
            "can you explain how this works?",
            true,
        ),
        (
            "samebot, explain this concept",
            20.,
            "here's the explanation...",
            15.,
            "what do you think about that explanation?",
            true,
        ),
        (
            "hello samebot",
            5.,
            "hi alice",
            3.,
            "hey, what time is it?",
            true,
        ),
    ]
    .into_iter()
    .map(|(starter, first_age, answer, age, text, required)| {
        let history = [
            ("samebot".into(), answer.into(), age),
            ("alice".into(), starter.into(), first_age),
        ];
        (
            decision_request(&history, "alice", text, follow_up(&history, "alice", text)),
            required,
        )
    })
}

#[test]
fn original_direct_follow_ups_reach_jev() {
    for (request, _) in old_follow_ups() {
        assert!(request["questions"]["should_respond"].is_object());
        assert_eq!(request["state"]["recent_messages"][1]["author"], "samebot");
    }
}

#[tokio::test]
#[ignore = "paid live OpenRouter evaluation"]
async fn original_live_follow_ups() -> Result<()> {
    let client = reqwest::Client::new();
    for (request, requires_reply) in old_follow_ups() {
        let score = live_score(&client, &request).await?;
        assert!((0.0..=1.0).contains(&score));
        if requires_reply {
            assert!(score >= FOLLOW_UP_THRESHOLD, "{request} {score}")
        }
    }
    Ok(())
}

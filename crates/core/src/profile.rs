use anyhow::{anyhow, ensure, Result};
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    creator::{answer_catalog, answer_content, cached_catalog, CreatorAnswer},
    models::ModelConfig,
    state::{AppState, ZhihuOpenSettings},
    tasks::{account_client, account_identity, agent_ok, job_step, load_model},
    zhihu::{as_str, count_field, ZhihuClient},
};

#[derive(Copy, Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Depth {
    #[default]
    Light,
    Medium,
    Deep,
    Full,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(crate) struct AnalysisRequest {
    pub depth: Depth,
    pub confirmed: bool,
}

impl Depth {
    fn limit(self) -> Option<usize> {
        match self {
            Self::Light => Some(24),
            Self::Medium => Some(50),
            Self::Deep => Some(100),
            Self::Full => None,
        }
    }
}

struct Analysis<'a> {
    state: &'a AppState,
    account: &'a str,
    job: &'a str,
    model: ModelConfig,
}

impl Analysis<'_> {
    async fn call(&self, stage: &str, mut payload: Value) -> Result<Value> {
        ensure!(
            account_identity(&self.state.db.lock().await.conn)?.0 == self.account,
            "分析期间账号已切换"
        );
        payload["model"] = json!(self.model);
        let result = self.state.agent.post(stage, &payload).await?;
        agent_ok(&result)?;
        Ok(result)
    }

    async fn domains(&self, entries: &[Value]) -> Result<Value> {
        let mut groups = Vec::new();
        for (index, batch) in entries.chunks(80).enumerate() {
            let result = self
                .call("/v1/profile/domains", json!({"titles":batch}))
                .await?;
            groups.push(result["domains"].clone());
            if index % 4 == 0 {
                job_step(
                    self.state,
                    self.job,
                    "归纳作答领域",
                    0.22 + 0.12 * (index * 80) as f64 / entries.len() as f64,
                    "正在按全部题目归纳主领域和分支",
                )
                .await;
            }
        }
        while groups.len() > 1 {
            let mut merged = Vec::new();
            for group in groups.chunks(12) {
                let result = self
                    .call("/v1/profile/domains", json!({"groups":group}))
                    .await?;
                merged.push(result["domains"].clone());
            }
            groups = merged;
        }
        Ok(groups.pop().unwrap_or_default())
    }

    async fn select(
        &self,
        depth: Depth,
        answers: &[CreatorAnswer],
    ) -> Result<(Vec<(usize, bool)>, Value)> {
        if depth != Depth::Full {
            let full = match depth {
                Depth::Deep => 10,
                Depth::Medium => 5,
                _ => 0,
            };
            return Ok((
                select_group(answers, (0..answers.len()).collect(), full, usize::MAX),
                Value::Null,
            ));
        }
        let titles: Vec<_> = answers
            .iter()
            .map(|a| json!([a.title, a.metrics.votes, a.metrics.favorites]))
            .collect();
        let domains = self.domains(&titles).await?;
        let mut buckets = vec![
            Vec::new();
            domains
                .as_array()
                .ok_or_else(|| anyhow!("模型未返回领域"))?
                .len()
        ];
        for (page, batch) in titles.chunks(60).enumerate() {
            let result = self
                .call(
                    "/v1/profile/classify",
                    json!({"domains":domains, "titles":batch}),
                )
                .await?;
            let labels = result["labels"]
                .as_array()
                .ok_or_else(|| anyhow!("模型未完成题目分类"))?;
            ensure!(labels.len() == batch.len(), "模型返回的分类不完整");
            for (index, value) in labels.iter().enumerate() {
                if let Some(group) = value.as_u64() {
                    buckets
                        .get_mut(group as usize)
                        .ok_or_else(|| anyhow!("模型返回未知领域"))?
                        .push(page * 60 + index);
                }
            }
            if page % 4 == 0 {
                job_step(
                    self.state,
                    self.job,
                    "匹配领域",
                    0.35 + 0.15 * (page * 60) as f64 / titles.len() as f64,
                    "正在为各领域选择代表作",
                )
                .await;
            }
        }
        let picks = buckets
            .into_iter()
            .flat_map(|indices| select_group(answers, indices, 10, 50))
            .collect();
        Ok((picks, domains))
    }
}

fn select_group(
    answers: &[CreatorAnswer],
    mut ids: Vec<usize>,
    full: usize,
    short: usize,
) -> Vec<(usize, bool)> {
    if full > 0 {
        ids.sort_by_cached_key(|&i| {
            let a = &answers[i];
            let votes = a.metrics.votes.unwrap_or(0);
            let favorites = a.metrics.favorites.unwrap_or(0);
            std::cmp::Reverse((
                votes.saturating_add(favorites),
                favorites,
                votes,
                a.created_time,
            ))
        });
    }
    ids.into_iter()
        .take(full.saturating_add(short))
        .enumerate()
        .map(|(rank, i)| (i, rank < full))
        .collect()
}

async fn articles(
    client: &ZhihuClient,
    secret: Option<&str>,
    token: &str,
    remaining: usize,
) -> Vec<Value> {
    if let Some(secret) = secret {
        if let Ok(data) = crate::zhihu_open::get(
            "user/contents",
            secret,
            &[
                ("ContentType", "article"),
                ("Limit", &remaining.to_string()),
            ],
        )
        .await
        {
            let rows: Vec<_> = data["Items"].as_array().into_iter().flatten().filter(|r| r["ContentType"]=="article")
                .map(|r| json!({"kind":"article","title":r["Title"],"text":r["Summary"],"voteups":r["LikeCount"],"summaryOnly":true})).take(remaining).collect();
            if !rows.is_empty() {
                return rows;
            }
        }
    }
    let mut rows = Vec::new();
    let mut next = Some(0);
    while let Some(offset) = next {
        let Ok((items, following)) = client.member_page(token, "articles", offset).await else {
            break;
        };
        rows.extend(items.iter().take(remaining - rows.len()).map(|r|
            json!({"kind":"article","title":r["title"],"text":r["excerpt"],"voteups":count_field(r,&["voteup_count"]), "summaryOnly":true})));
        if rows.len() == remaining {
            break;
        }
        next = following;
    }
    rows
}

pub(crate) async fn analyze(
    state: &AppState,
    job: &str,
    depth: Depth,
) -> Result<(String, usize, Value)> {
    let (account, token, client) = account_client(state).await?;
    let (open, model) = {
        let db = state.db.lock().await;
        (ZhihuOpenSettings::load(&db)?, load_model(&db))
    };
    let secret = open
        .profile_enabled(&account)
        .then_some(open.secret.as_str());
    let run = Analysis {
        state,
        account: &account,
        job,
        model,
    };
    job_step(
        state,
        job,
        "读取历史作答",
        0.12,
        "正在读取当前账号的创作目录",
    )
    .await;
    let live = answer_catalog(state, job, &account, &token, &client, secret, depth.limit()).await;
    let mut used_snapshot = false;
    let mut catalog = match live {
        Ok((rows, _)) => rows,
        Err(error) => {
            let cache = cached_catalog(&state.db.lock().await.conn, &account, depth.limit())?;
            if cache.is_empty() && depth != Depth::Light {
                return Err(error);
            }
            if !cache.is_empty() {
                used_snapshot = true;
                job_step(
                    state,
                    job,
                    "读取本机记录",
                    0.20,
                    "知乎暂不可用，使用当前账号最近一次同步的作答目录",
                )
                .await;
            }
            cache
        }
    };
    {
        let mut db = state.db.lock().await;
        let tx = db.conn.transaction()?;
        ensure!(account_identity(&tx)?.0 == account, "知乎账号已切换");
        let mut remember = tx.prepare("INSERT OR IGNORE INTO answered_questions VALUES (?1,?2)")?;
        let mut metrics = tx.prepare(
            "SELECT json_extract(metrics,'$.favorites'),json_extract(metrics,'$.votes')
            FROM creator_answers WHERE account_id=?1 AND answer_id=?2",
        )?;
        for a in &mut catalog {
            if !a.question_id.is_empty() {
                remember.execute(params![account, a.question_id])?;
            }
            if a.metrics.favorites.is_none() || a.metrics.votes.is_none() {
                if let Some((favorites, votes)) = metrics
                    .query_row(params![account, a.id], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()?
                {
                    a.metrics.favorites = a.metrics.favorites.or(favorites);
                    a.metrics.votes = a.metrics.votes.or(votes);
                }
            }
        }
        drop((metrics, remember));
        tx.commit()?;
    }
    ensure!(
        !catalog.is_empty() || depth == Depth::Light,
        "未获取到可分析的历史回答"
    );
    let (picks, domains) = run.select(depth, &catalog).await?;
    let mut samples = Vec::new();
    for (pos, &(i, full)) in picks.iter().enumerate() {
        let answer = &catalog[i];
        let mut text = answer.excerpt.clone();
        if full || text.trim().is_empty() {
            let cached: Option<String> = state.db.lock().await.conn.query_row(
                "SELECT content FROM creator_answers WHERE account_id=?1 AND answer_id=?2 AND truncated=0 AND trim(content)<>'' AND (?3 IS NULL OR updated_time IS ?3)",
                params![account,answer.id,answer.updated_time], |r| r.get(0)).optional()?;
            text = match cached {
                Some(content) => content,
                None => match answer_content(&client, secret, &answer.id).await {
                    Ok((body, false)) => body,
                    Ok((body, true)) if !full => body,
                    _ if !full => String::new(),
                    _ => anyhow::bail!(
                        "无法取得《{}》的完整正文，请稍后重试或选择浅分析",
                        answer.title
                    ),
                },
            };
        }
        samples.push(
            json!({"kind":"answer", "title":answer.title, "voteups":answer.metrics.votes,
            "favorites":if depth == Depth::Light { None } else { answer.metrics.favorites }, "text":text, "full":full, "summaryOnly":!full}),
        );
        if pos % 10 == 0 {
            job_step(
                state,
                job,
                "整理代表作",
                0.51 + 0.08 * pos as f64 / picks.len() as f64,
                "正在整理摘录与回答正文",
            )
            .await;
        }
    }
    if depth == Depth::Light && samples.len() < 24 {
        samples.extend(articles(&client, secret, &token, 24 - samples.len()).await);
    }
    ensure!(
        !samples.is_empty(),
        "未能获取当前账号的公开创作，请检查主页、网络或稍后重试"
    );
    let count = samples.len();
    let prepared = run
        .call("/v1/profile/prepare", json!({"samples":samples}))
        .await?;
    let mut blocks: Vec<String> = serde_json::from_value(prepared["blocks"].clone())?;
    ensure!(!blocks.is_empty(), "未取得可供分析的材料");
    while blocks.len() > 1 {
        let mut notes = Vec::new();
        for (i, block) in blocks.iter().enumerate() {
            job_step(
                state,
                job,
                "研读代表作",
                0.60 + 0.14 * i as f64 / blocks.len() as f64,
                "正在分段研读并汇总文风依据",
            )
            .await;
            let reply = run
                .call("/v1/profile/notes", json!({"block":block}))
                .await?;
            notes.push(as_str(&reply, &["note"]));
        }
        let reply = run
            .call("/v1/profile/prepare", json!({"notes":notes}))
            .await?;
        let next: Vec<String> = serde_json::from_value(reply["blocks"].clone())?;
        ensure!(
            !next.is_empty() && next.len() < blocks.len(),
            "模型未能压缩阅读笔记"
        );
        blocks = next;
    }
    job_step(state, job, "归纳画像", 0.75, "正在归纳擅长领域与写作习惯").await;
    let mut result = run
        .call(
            "/v1/profile",
            json!({"block":blocks[0],"domains":domains,"sampleSize":count}),
        )
        .await?;
    if used_snapshot {
        if let Some(evidence) = result["evidence"].as_array_mut() {
            evidence.push(json!("本次使用了当前账号最近一次同步到本机的作答目录。"));
        }
    }
    result["samples"] = prepared["examples"].clone();
    Ok((account, count, result))
}

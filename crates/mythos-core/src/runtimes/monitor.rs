//! Read-only discovery follows the reporting generation, never the saved or
//! staged project. Pages use the same bounded watch lists as explicit reads.
use super::{may_ask, Refused, RuntimeStates, RuntimeStatus};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Monitor {
    #[serde(default)]
    pub filter: String,
    #[serde(default)]
    pub offset: usize,
    #[serde(default = "page_size")]
    pub limit: usize,
}
fn page_size() -> usize {
    32
}

pub(crate) struct Page {
    pub generation: u64,
    pub system: RuntimeStatus,
    pub total: usize,
    pub names: Vec<String>,
}

impl RuntimeStates {
    pub(crate) fn monitor(
        &self,
        id: &str,
        project: &str,
        request: &Monitor,
    ) -> Result<Page, Refused> {
        let inner = self.0.read().unwrap_or_else(|e| e.into_inner());
        may_ask(&inner, id, Some(project), "monitor")?;
        let (generation, status) = &inner.statuses[id];
        let config = inner
            .configs
            .get(id)
            .and_then(|all| all.get(generation))
            .ok_or(Refused::NotLoaded)?;
        let (names, total) = select(config, request);
        Ok(Page {
            generation: *generation,
            system: status.clone(),
            total,
            names,
        })
    }

    pub(crate) fn still_reporting(&self, id: &str, generation: u64) -> bool {
        let inner = self.0.read().unwrap_or_else(|e| e.into_inner());
        inner
            .statuses
            .get(id)
            .is_some_and(|(current, _)| *current == generation)
    }
}

// Offset into a multidimensional array in row-major order. Never allocate
// a collection the size of the array, even for large untrusted bounds.
fn index(bounds: &[(i64, i64)], mut at: usize) -> String {
    let mut components = vec![];
    for &(lo, hi) in bounds.iter().rev() {
        let width = (hi as i128 - lo as i128 + 1) as u128;
        components.push((lo as i128 + (at as u128 % width) as i128).to_string());
        at = (at as u128 / width) as usize;
    }
    components.reverse();
    format!("[{}]", components.join(","))
}

fn select(config: &Value, request: &Monitor) -> (Vec<String>, usize) {
    let mut selector = Selector {
        request,
        needle: request.filter.trim().to_ascii_lowercase(),
        names: vec![],
        total: 0,
    };
    let many = config["programs"].as_array().is_some_and(|p| p.len() > 1);
    for program in config
        .get("program")
        .into_iter()
        .chain(config["programs"].as_array().into_iter().flatten())
    {
        let Some(owner) = program["name"].as_str() else {
            continue;
        };
        for symbol in program["symbols"].as_array().into_iter().flatten() {
            let Some(path) = symbol["path"].as_str() else {
                continue;
            };
            if path.starts_with("__") && !path.starts_with("__FC.") || path.ends_with(".__called") {
                continue;
            }
            let name = if many {
                format!("{owner}.{path}")
            } else {
                path.into()
            };
            selector.visit(symbol, &name, &mut Vec::new());
        }
    }
    (selector.names, selector.total)
}

struct Dimension {
    position: usize,
    bounds: Vec<(i64, i64)>,
    count: usize,
}
struct Selector<'a> {
    request: &'a Monitor,
    needle: String,
    names: Vec<String>,
    total: usize,
}
impl Selector<'_> {
    fn visit(&mut self, symbol: &Value, path: &str, dimensions: &mut Vec<Dimension>) {
        let depth = dimensions.len();
        if let Some(a) = symbol["array"]["bounds"].as_array() {
            let Ok(bounds) = serde_json::from_value::<Vec<(i64, i64)>>(Value::Array(a.clone()))
            else {
                return;
            };
            if bounds.is_empty() || bounds.iter().any(|(lo, hi)| hi < lo) {
                return;
            }
            let count = bounds.iter().fold(1usize, |n, (lo, hi)| {
                n.saturating_mul(
                    usize::try_from(*hi as i128 - *lo as i128 + 1).unwrap_or(usize::MAX),
                )
            });
            dimensions.push(Dimension {
                position: path.len(),
                bounds,
                count,
            });
        }
        if let Some(fields) = symbol["watch_members"].as_array() {
            for field in fields {
                if let Some(name) = field["name"].as_str() {
                    self.visit(field, &format!("{path}.{name}"), dimensions);
                }
            }
        } else if path.to_ascii_lowercase().contains(&self.needle) {
            let length = dimensions
                .iter()
                .fold(1usize, |n, d| n.saturating_mul(d.count));
            let start = self.request.offset.saturating_sub(self.total);
            self.total = self.total.saturating_add(length);
            for mut at in (start..length).take(self.request.limit.saturating_sub(self.names.len()))
            {
                let mut name = path.to_owned();
                for d in dimensions.iter().rev() {
                    name.insert_str(d.position, &index(&d.bounds, at % d.count));
                    at /= d.count;
                }
                self.names.push(name);
            }
        }
        dimensions.truncate(depth);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn pages_only_user_variables_including_frames_private_members_and_array_elements() {
        let config = json!({"programs":[{"name":"Main","symbols":[{"path":"__LD_0"},{"path":"valve.State","private":true},{"path":"a","array":{"bounds":[[-1,1],[1,2]]}},{"path":"__FC.Sum.__called"},{"path":"__FC.Sum.x"}]},{"name":"Test","symbols":[{"path":"ok"}]}]});
        let mut request: Monitor = serde_json::from_value(json!({"offset":5,"limit":3})).unwrap();
        assert_eq!(
            select(&config, &request),
            (
                vec![
                    "Main.a[1,1]".into(),
                    "Main.a[1,2]".into(),
                    "Main.__FC.Sum.x".into()
                ],
                9
            )
        );
        request.filter = "STATE".into();
        request.offset = 0;
        assert_eq!(
            select(&config, &request),
            (vec!["Main.valve.State".into()], 1)
        );
        assert_eq!(
            select(&json!({"program":config["programs"][0]}), &request),
            (vec!["valve.State".into()], 1)
        );
    }

    #[test]
    fn composite_array_paging_uses_declared_subscripts_without_materializing_elements() {
        let config = json!({"program":{"name":"Test","symbols":[{
            "path":"bank","array":{"bounds":[[-1,1000000]]},
            "watch_members":[{"name":"alarm"},{"name":"status","watch_members":[
                {"name":"samples","array":{"bounds":[[1,2],[0,1]]}}
            ]}]
        }]}});
        let q: Monitor =
            serde_json::from_value(json!({"filter":"samples","offset":3,"limit":2})).unwrap();
        assert_eq!(
            select(&config, &q),
            (
                vec![
                    "bank[-1].status.samples[2,1]".into(),
                    "bank[0].status.samples[1,0]".into()
                ],
                4000008
            )
        );
    }
}

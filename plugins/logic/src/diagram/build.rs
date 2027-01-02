//! PLCopen element and connection writers for structured diagram operations.
use super::{
    bad, child, esc, id, ident, insert_xml, splice, Call, Contact, Leg, Mode, Node, Result,
};

pub(super) fn terminal(body: Node<'_, '_>, name: &str) -> Result<u32> {
    let step = body
        .children()
        .find(|n| n.has_tag_name("step") && n.attribute("name") == Some(name))
        .ok_or_else(|| bad("Unknown predecessor step."))?;
    let from = id(step)?;
    for n in body.children().filter(|n| !n.has_tag_name("actionBlock")) {
        if n.descendants()
            .any(|p| p.attribute("refLocalId").and_then(|v| v.parse().ok()) == Some(from))
        {
            return Err(bad("Append only after a terminal step."));
        }
    }
    Ok(from)
}
pub(super) struct Builder {
    pub(super) next: u32,
    pub(super) y: i32,
    pub(super) xml: String,
}
fn connection(from: u32) -> String {
    format!(r#"<connection refLocalId="{from}"/>"#)
}
fn inline(st: &str) -> String {
    format!(
        r#"<ST><xhtml:p xmlns:xhtml="http://www.w3.org/1999/xhtml">{}</xhtml:p></ST>"#,
        esc(st)
    )
}
impl Builder {
    fn node(&mut self, tag: &str, attrs: &str, x: i32, y: i32, content: &str) -> u32 {
        let i = self.next;
        self.next += 1;
        self.xml.push_str(&format!(
            "\n            <{tag} localId=\"{i}\"{attrs}><position x=\"{x}\" y=\"{y}\"/>{content}</{tag}>"
        ));
        i
    }
    pub(super) fn rung(
        &mut self,
        source: &str,
        body: Node<'_, '_>,
        paths: &[Vec<Contact>],
        coil: &str,
        call: Option<&Call>,
    ) -> Result<String> {
        if paths.is_empty()
            || paths.len() > 12
            || paths.iter().any(|p| p.is_empty() || p.len() > 32)
        {
            return Err(bad("Use 1–12 paths of 1–32 contacts each."));
        }
        let left = id(child(body, "leftPowerRail")?)?;
        let right = child(body, "rightPowerRail")?;
        let mut x = 0;
        let mut feed = String::new();
        for (row, path) in paths.iter().enumerate() {
            let mut from = left;
            let mut col = 72;
            for c in path {
                from = self.contact(from, c, col, self.y + row as i32 * 78);
                col += 105;
            }
            x = x.max(col);
            feed.push_str(&connection(from));
        }
        if let Some(c) = call {
            if c.inputs.len() + c.outputs.len() > 48 {
                return Err(bad("Too many call pins."));
            }
            let mut attr = format!(
                " typeName=\"{}\" width=\"130\" height=\"{}\"",
                esc(&c.name),
                40 + 20 * c.inputs.len().max(c.outputs.len())
            );
            if let Some(instance) = &c.instance {
                attr.push_str(&format!(" instanceName=\"{}\"", ident(instance)?))
            }
            let mut inputs = format!(
                r#"<variable formalParameter="{}"><connectionPointIn>{feed}</connectionPointIn></variable>"#,
                ident(&c.power_in)?
            );
            for (pin, value) in &c.inputs {
                inputs.push_str(&format!(
                    r#"<variable formalParameter="{}"><connectionPointIn><expression>{}</expression></connectionPointIn></variable>"#,ident(pin)?,esc(value)
                ));
            }
            let mut outputs = String::new();
            for pin in std::iter::once(&c.power_out).chain(&c.outputs) {
                outputs.push_str(&format!(
                    r#"<variable formalParameter="{}"><connectionPointOut/></variable>"#,
                    ident(pin)?
                ));
            }
            let content = format!(
                "<inputVariables>{inputs}</inputVariables><inOutVariables/><outputVariables>{outputs}</outputVariables>"
            );
            let block = self.node("block", &attr, x, self.y - 20, &content);
            feed = format!(
                r#"<connection refLocalId="{block}" formalParameter="{}"/>"#,
                c.power_out
            );
            x += 200;
        }
        let content = format!(
            "<connectionPointIn>{feed}</connectionPointIn><connectionPointOut/><variable>{}</variable>",esc(coil)
        );
        let last = self.node("coil", "", x, self.y, &content);
        // Extend the right rail for wide rungs, keeping all older connections intact.
        let right_x = child(right, "position")?
            .attribute_node("x")
            .ok_or_else(|| bad("Missing right rail position."))?;
        let mut updated = splice(
            source,
            right,
            &format!(
                "\n              <connectionPointIn>{}</connectionPointIn>",
                connection(last)
            ),
        )?;
        if right_x
            .value()
            .parse::<i32>()
            .is_ok_and(|old| old < x + 100)
        {
            updated.replace_range(right_x.range_value(), &(x + 100).to_string());
        }
        insert_xml(&mut updated, right.range().start, &self.xml);
        Ok(updated)
    }
    pub(super) fn transition(&mut self, from: u32, condition: &str, x: i32) -> u32 {
        let content = format!(
            r#"<connectionPointIn>{}</connectionPointIn><connectionPointOut/><condition><inline name="">{}</inline></condition>"#,
            connection(from),
            inline(condition)
        );
        self.node("transition", "", x, self.y, &content)
    }
    pub(super) fn step(
        &mut self,
        from: u32,
        name: &str,
        action: Option<&str>,
        x: i32,
    ) -> Result<u32> {
        let action_port = if action.is_some() {
            r#"<connectionPointOutAction formalParameter=""/>"#
        } else {
            ""
        };
        let content = format!(
            r#"<connectionPointIn>{}</connectionPointIn><connectionPointOut formalParameter=""/>{action_port}"#,
            connection(from)
        );
        let step = self.node(
            "step",
            &format!(" name=\"{}\"", ident(name)?),
            x,
            self.y + 40,
            &content,
        );
        if let Some(st) = action {
            let a = self.next;
            self.next += 1;
            let content = format!(
                r#"<connectionPointIn>{}</connectionPointIn><action localId="{a}" qualifier="N"><relPosition x="0" y="0"/><inline>{}</inline></action>"#,
                connection(step),
                inline(st)
            );
            self.node("actionBlock", "", x + 90, self.y + 40, &content);
        }
        Ok(step)
    }
    pub(super) fn fork(&mut self, from: u32, mode: &Mode, paths: &[Leg], join: &str) -> Result<()> {
        if !(2..=8).contains(&paths.len()) {
            return Err(bad("A branch needs 2–8 paths."));
        }
        let sim = matches!(mode, Mode::Simultaneous);
        let prefix = if sim { "simultaneous" } else { "selection" };
        let from = if sim {
            if paths
                .iter()
                .any(|p| p.enter != paths[0].enter || p.exit != paths[0].exit)
            {
                return Err(bad(
                    "Simultaneous paths share their entry and exit conditions.",
                ));
            }
            let t = self.transition(from, &paths[0].enter, 0);
            self.y += 40;
            t
        } else {
            from
        };
        let start = self.node(
            &format!("{prefix}Divergence"),
            "",
            0,
            self.y,
            &format!(
                "<connectionPointIn>{}</connectionPointIn>{}",
                connection(from),
                r#"<connectionPointOut formalParameter=""/>"#.repeat(paths.len())
            ),
        );
        self.y += 35;
        let mut inputs = String::new();
        for (i, path) in paths.iter().enumerate() {
            let x = i as i32 * 240;
            let input = if sim {
                start
            } else {
                self.transition(start, &path.enter, x)
            };
            let step = self.step(input, &path.name, path.action.as_deref(), x)?;
            self.y += 100;
            let end = if sim {
                step
            } else {
                self.transition(step, &path.exit, x)
            };
            self.y -= 100;
            inputs.push_str(&format!(
                "<connectionPointIn>{}</connectionPointIn>",
                connection(end)
            ));
        }
        self.y += 150;
        let end = self.node(
            &format!("{prefix}Convergence"),
            "",
            0,
            self.y,
            &format!(r#"{inputs}<connectionPointOut formalParameter=""/>"#),
        );
        self.y += 40;
        let end = if sim {
            self.transition(end, &paths[0].exit, 0)
        } else {
            end
        };
        self.step(end, join, None, 0)?;
        Ok(())
    }
}

/// Add a bypass only when the existing span has one unambiguous entry and exit.
/// Use the same coordinates as the source rung. No existing node is renumbered.
impl Builder {
    pub(super) fn parallel(
        &mut self,
        source: &str,
        body: Node<'_, '_>,
        first: u32,
        last: u32,
        contact: &Contact,
    ) -> Result<String> {
        use std::collections::BTreeMap;
        let mut consumers = BTreeMap::new();
        let mut by_id = BTreeMap::new();
        for node in body.children().filter(|n| n.has_attribute("localId")) {
            if by_id.insert(id(node)?, node).is_some() {
                return Err(bad("Duplicate local ID."));
            }
            for conn in node.descendants().filter(|n| n.has_tag_name("connection")) {
                if let Some(from) = conn
                    .attribute("refLocalId")
                    .and_then(|s| s.parse::<u32>().ok())
                {
                    consumers.entry(from).or_insert_with(Vec::new).push(node);
                }
            }
        }
        let begin = *by_id
            .get(&first)
            .filter(|n| n.has_tag_name("contact"))
            .ok_or_else(|| bad("Start on a contact."))?;
        let feed = child(child(begin, "connectionPointIn")?, "connection")?;
        let input = feed
            .attribute("refLocalId")
            .and_then(|s| s.parse::<u32>().ok())
            .ok_or_else(|| bad("Missing power input."))?;
        if !by_id
            .get(&input)
            .is_some_and(|n| n.has_tag_name("leftPowerRail") || n.has_tag_name("contact"))
        {
            return Err(bad("Start after a contact or the left rail."));
        }
        let mut at = first;
        let join = loop {
            let targets = consumers
                .remove(&at)
                .ok_or_else(|| bad("No path to the end contact."))?;
            if targets.len() != 1 {
                return Err(bad("This span crosses a split."));
            }
            let next = targets[0];
            if !next.has_tag_name("contact") && !next.has_tag_name("coil") {
                return Err(bad("Rejoin at a contact or coil."));
            }
            let point = child(next, "connectionPointIn")?;
            child(point, "connection")?;
            if at == last {
                break point;
            }
            if !next.has_tag_name("contact") {
                return Err(bad("End the path before the coil."));
            }
            at = id(next)?;
        };
        let pos = child(begin, "position")?;
        let coord = |attr| {
            pos.attribute(attr)
                .and_then(|v| v.parse::<i32>().ok())
                .filter(|v| (-1_000_000..=1_000_000).contains(v))
                .ok_or_else(|| bad("Unsupported contact position."))
        };
        let fresh = self.contact(input, contact, coord("x")?, coord("y")? + 48);
        let mut updated = splice(source, join, &connection(fresh))?;
        // The edit above is inside the joining element, so its start offset is unchanged.
        let end = join
            .parent_element()
            .ok_or_else(|| bad("Missing contact or coil at the join."))?
            .range()
            .start;
        insert_xml(&mut updated, end, &self.xml);
        Ok(updated)
    }

    fn contact(&mut self, from: u32, c: &Contact, x: i32, y: i32) -> u32 {
        let content = format!(
            "<connectionPointIn>{}</connectionPointIn><connectionPointOut/><variable>{}</variable>",
            connection(from),
            esc(&c.name)
        );
        self.node(
            "contact",
            if c.negated { " negated=\"true\"" } else { "" },
            x,
            y,
            &content,
        )
    }
}

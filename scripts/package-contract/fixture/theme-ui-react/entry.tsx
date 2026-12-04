import {
  base,
  system,
  dark,
  css,
  cx,
  rules,
  styled,
  createComponents
} from "@mincho-js/preset-theme-ui-react";
import { step } from "./spacing.js";
import { systemClass } from "@mincho-js/preset-theme-ui";

const { Button, Heading, Link } = system.components({
  buttons: {
    primary: {
      bg: "primary",
      color: "background",
      fontWeight: "heading",
      px: 2,
      py: 1
    },
    secondary: { variant: "buttons.primary", bg: "secondary" }
  },
  text: { display: { color: "primary" } }
});
const generic = createComponents(system, {
  text: { accent: { color: "secondary" } }
});
const Note = styled.aside({ base: { p: 1, color: "text" } });
const parent = rules({ base: { p: 1 } });
const extended = rules.extends(parent, { base: { color: "text" } });
const labels = system.rules.multiple({
  label: { base: { fontWeight: "heading" } }
});
const labelClass = css({ color: "primary" });
const baseClass = base.css({ color: "text" });
const darkClass = dark.css({ color: "text" });

const alternate = { px: 1, color: "secondary" } as const;
const responsive = { px: { base: 3, _lg: 4 }, color: "primary" } as const;
const active = { px: 3, color: "primary" } as const;
const hover = { color: { _hover: "primary" } } as const;

const { Box } = system.components({
  variants: {
    parent: { px: 2, paddingLeft: 3 },
    alone: { variant: "variants.parent" },
    before: { paddingLeft: 2, variant: "variants.parent" },
    after: { variant: "variants.parent", paddingLeft: 2 },
    beforePx: { px: 4, variant: "variants.parent" },
    afterPx: { variant: "variants.parent", px: 4 },
    reversed: { paddingLeft: 3, px: 2 },
    flat16: { paddingLeft: 3, paddingRight: 2 },
    flat8: { paddingLeft: 2, paddingRight: 2 },
    flat32: { paddingLeft: 4, paddingRight: 4 },
    inline: { ...alternate, _lg: { "@supports (display: grid)": active } },
    grouped: {
      ...alternate,
      _lg: { "@supports": { "(display: grid)": active } }
    },
    named: { ...alternate, _lg: active },
    falseQuery: {
      ...alternate,
      _lg: { "@supports (display: mincho-unsupported)": active }
    },
    responsive: {
      ...alternate,
      _lg: { "@supports (display: grid)": responsive }
    },
    hoverInline: { ...alternate, _lg: { "@supports (display: grid)": hover } },
    hoverGrouped: {
      ...alternate,
      _lg: { "@supports": { "(display: grid)": hover } }
    },
    inlineLast: {
      ...alternate,
      _lg: {
        "@supports": { "(display: grid)": { px: 3 } },
        "@supports (display: grid)": { paddingLeft: 4 }
      }
    },
    groupedLast: {
      ...alternate,
      _lg: {
        "@supports (display: grid)": { paddingLeft: 4 },
        "@supports": { "(display: grid)": { px: 3 } }
      }
    }
  }
});

const Ratio = styled.div({
  props: {
    ratio: { targets: ["aspectRatio"], base: 1.5 },
    width: { targets: ["width"], base: 12 }
  }
});
const StringRatio = styled.div({
  props: {
    ratio: { targets: ["aspectRatio"], base: "3 / 2" }
  }
});
const DecimalRatio = styled.div({
  props: {
    ratio: { targets: ["aspectRatio"], base: "1.5" }
  }
});

const keyedClass = css({ p: step, color: "primary" });

function DefaultStyleTarget({
  style = { opacity: 0.5 },
  ...props
}: {
  id?: string;
  className?: string;
  style?: { opacity?: number };
}) {
  return <div {...props} style={style} />;
}

export function BoundaryCases() {
  const shared = { title: "scoped" };
  const variants = [
    "parent",
    "alone",
    "before",
    "after",
    "beforePx",
    "afterPx",
    "reversed",
    "flat16",
    "flat8",
    "flat32",
    "inline",
    "grouped",
    "named",
    "falseQuery",
    "responsive",
    "hoverInline",
    "hoverGrouped",
    "inlineLast",
    "groupedLast"
  ] as const;
  return (
    <section className={systemClass}>
      {variants.map((variant) => (
        <Box key={variant} id={variant} variant={variant}>
          {variant}
        </Box>
      ))}
      <div key="before" {...shared} id="keyBefore" className={keyedClass} />
      <div {...shared} key="after" id="keyAfter" className={keyedClass} />
      <div
        key="beforeCss"
        {...shared}
        id="keyBeforeCss"
        className={keyedClass}
        css={{ paddingLeft: 3 }}
      />
      <div
        {...shared}
        key="afterCss"
        id="keyAfterCss"
        className={keyedClass}
        css={{ paddingLeft: 3 }}
      />
      <Ratio as={DefaultStyleTarget} id="defaultStyle" />
      <Ratio as={DefaultStyleTarget} id="emptyStyle" style={{}} />
      <Ratio
        as={DefaultStyleTarget}
        id="callerStyle"
        width={24}
        style={{ opacity: 0.75 }}
      />
      <Ratio id="ratioNumeric" ratio={1.5} width={24} />
      <Ratio id="ratioParent" ratio={2} width={36}>
        <Ratio id="ratioOmitted" />
        <Ratio id="ratioSibling" ratio="3 / 2" width={16} />
      </Ratio>
      <Ratio id="ratioDecimal" ratio="1.5" />
      <StringRatio id="ratioStringFallback" />
      <DecimalRatio id="ratioDecimalFallback" />
      <div id="reactRatio" style={{ aspectRatio: 1.5 }} />
    </section>
  );
}

export function App() {
  return (
    <main className={systemClass} css={{ p: 2, bg: "background" }}>
      <Heading as="h1" id="heading" variant="display">
        Theme UI heading
      </Heading>
      <Button id="secondary" variant="secondary" css={{ px: 3 }}>
        Continue
      </Button>
      <Button id="root-variant" variant="text.display">
        Root variant
      </Button>
      <Link href="/docs">Documentation</Link>
      <generic.Text id="generic" variant="accent">
        Generic factory
      </generic.Text>
      <Note id="recipe" className={cx(extended(), labels.label(), labelClass)}>
        Recipe
      </Note>
      <span className={baseClass}>Base definition</span>
      <span className={darkClass}>Dark definition</span>
    </main>
  );
}

export { systemVars as vars } from "@mincho-js/preset-theme-ui";

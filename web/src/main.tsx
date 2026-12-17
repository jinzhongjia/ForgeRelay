import { render } from "solid-js/web";
import App from "./App";
import { I18nProvider } from "./i18n";
import "./styles/tokens.css";
import "./styles/global.css";
import "./highlight/shiki-colors.css";

const root = document.getElementById("root");
if (root !== null) {
  render(
    () => (
      <I18nProvider>
        <App />
      </I18nProvider>
    ),
    root,
  );
}

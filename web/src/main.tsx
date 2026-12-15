import { render } from "solid-js/web";
import App from "./App";
import "./styles/tokens.css";
import "./styles/global.css";

const root = document.getElementById("root");
if (root !== null) {
  render(() => <App />, root);
}

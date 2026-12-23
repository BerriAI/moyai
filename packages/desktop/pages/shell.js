const params = new URLSearchParams(location.search)
const view = document.querySelector(`[data-view="${params.get("view")}"]`)
view.hidden = false
for (const host of document.querySelectorAll(".host")) host.textContent = params.get("host")
view.querySelector("input")?.focus()

for (const button of document.querySelectorAll("[data-action]")) {
  button.addEventListener("click", async () => {
    await window.moyaiShell[button.dataset.action]()
    if (button.dataset.action === "signIn") view.querySelector(".waiting").hidden = false
  })
}

document.querySelector("form").addEventListener("submit", async event => {
  event.preventDefault()
  const button = event.target.querySelector("button")
  const error = event.target.querySelector(".error")
  error.hidden = true
  button.disabled = true
  const message = await window.moyaiShell.connect(document.querySelector("#address").value)
  button.disabled = false
  error.textContent = message ?? ""
  error.hidden = !message
})

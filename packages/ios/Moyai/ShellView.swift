import SwiftUI

/// The app's own screens: choose a server, sign in, and offline. Same copy as packages/desktop/pages/shell.html.
struct ShellView: View {
  @Environment(AppModel.self) private var model
  @State private var address = ""
  @FocusState private var addressFocused: Bool

  var body: some View {
    VStack(spacing: 28) {
      HStack(spacing: 12) {
        Image("MoyaiMark").resizable().frame(width: 40, height: 40).accessibilityHidden(true)
        Text("Moyai").font(.system(size: 36, weight: .semibold)).tracking(-1.2)
      }
      Group {
        switch model.screen {
        case .connect: connect
        case .signIn: signIn
        case .offline: offline
        case .starting, .web: EmptyView()
        }
      }
      .frame(maxWidth: 360)
    }
    .padding(24)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color(uiColor: .systemBackground))
  }

  private var connect: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Your Moyai address").font(.subheadline.weight(.medium))
      TextField("moyai.example.com", text: $address)
        .textContentType(.URL)
        .keyboardType(.URL)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .submitLabel(.go)
        .focused($addressFocused)
        .onSubmit(submit)
        .padding(.horizontal, 14)
        .frame(height: 50)
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(uiColor: .separator)))
        .accessibilityIdentifier("address")
      if let error = model.connectError {
        Text(error).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("connect-error")
      }
      PrimaryButton(model.connecting ? "Connecting…" : "Connect", action: submit).disabled(model.connecting)
    }
    .onAppear { addressFocused = true }
  }

  private var signIn: some View {
    VStack(spacing: 12) {
      Text("Sign in to \(model.host)").multilineTextAlignment(.center)
      PrimaryButton("Continue in Safari") { Task { await model.signIn() } }
      if model.waitingForSignIn {
        Text("Finish signing in in Safari. Nothing opened? Try again.").font(.footnote).foregroundStyle(.secondary)
      }
      QuietButton("Use another server") { Task { await model.changeServer() } }
    }
  }

  private var offline: some View {
    VStack(spacing: 12) {
      Text("Can’t reach \(model.host). Retrying…").multilineTextAlignment(.center)
      PrimaryButton("Try now") { model.load() }
      QuietButton("Use another server") { Task { await model.changeServer() } }
    }
  }

  private func submit() {
    Task { await model.connect(address) }
  }
}

private struct PrimaryButton: View {
  let title: String
  let action: () -> Void
  init(_ title: String, action: @escaping () -> Void) { self.title = title; self.action = action }

  var body: some View {
    Button(action: action) {
      Text(title).font(.body.weight(.semibold)).frame(maxWidth: .infinity).frame(height: 50)
    }
    .buttonStyle(.borderedProminent)
    .buttonBorderShape(.roundedRectangle(radius: 10))
    .tint(Color("AccentColor"))
  }
}

private struct QuietButton: View {
  let title: String
  let action: () -> Void
  init(_ title: String, action: @escaping () -> Void) { self.title = title; self.action = action }

  var body: some View {
    Button(title, action: action).foregroundStyle(.secondary).frame(height: 44)
  }
}

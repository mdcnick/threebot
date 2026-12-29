import XCTest
@testable import ThreebotCore

/// WebKit's completion handler for a page's alert, confirm or prompt must be called exactly once,
/// however the dialog ends.
@MainActor
final class ScriptDialogTests: XCTestCase {
    func testLaterCancelsAndTapsDoNotAnswerAgain() {
        var answers: [String] = []
        let dialog = ScriptDialog { answers.append("cancelled") }
        // load() cancels, then the new page's didCommit may, then a tap that was already under way.
        dialog.cancel()
        dialog.cancel()
        dialog.answer { answers.append("ok") }
        XCTAssertEqual(answers, ["cancelled"])
    }

    func testCancelAfterATapKeepsTheTapsAnswer() {
        var answers: [String] = []
        let dialog = ScriptDialog { answers.append("cancelled") }
        dialog.answer { answers.append("ok") }
        dialog.cancel()
        XCTAssertEqual(answers, ["ok"])
    }

    func testCancellingFromInsideTheAnswerDoesNotAnswerAgain() {
        var answers: [String] = []
        weak var open: ScriptDialog?
        let dialog = ScriptDialog {
            answers.append("cancelled")
            open?.cancel()
            open?.answer { answers.append("ok") }
        }
        open = dialog
        dialog.cancel()
        XCTAssertEqual(answers, ["cancelled"])
    }

    func testDialogDroppedWithoutATapAnswersAsCancelled() {
        var answers: [String] = []
        var dialog: ScriptDialog? = ScriptDialog { answers.append("cancelled") }
        XCTAssertNotNil(dialog)
        XCTAssertEqual(answers, [])
        dialog = nil
        XCTAssertEqual(answers, ["cancelled"])
    }

    func testDroppingAnAnsweredDialogDoesNotAnswerAgain() {
        var answers: [String] = []
        var cancelled: ScriptDialog? = ScriptDialog { answers.append("cancelled") }
        cancelled?.cancel()
        cancelled = nil
        var tapped: ScriptDialog? = ScriptDialog { answers.append("cancelled") }
        tapped?.answer { answers.append("ok") }
        tapped = nil
        XCTAssertEqual(answers, ["cancelled", "ok"])
    }

    func testCancelWhileTheAlertAnimatesInAnswersAtOnceAndDismissesAfterwards() {
        var events: [String] = []
        let dialog = ScriptDialog { events.append("cancelled") }
        dialog.willPresent()
        dialog.cancel()
        dialog.whenPresented { events.append("dismissed") }
        XCTAssertEqual(events, ["cancelled"])
        dialog.didPresent()
        XCTAssertEqual(events, ["cancelled", "dismissed"])
        dialog.didPresent()
        XCTAssertEqual(events, ["cancelled", "dismissed"])
    }

    func testCancelAfterTheAlertAnimatedInDismissesAtOnce() {
        var events: [String] = []
        let dialog = ScriptDialog { events.append("cancelled") }
        dialog.willPresent()
        dialog.didPresent()
        XCTAssertEqual(events, [])
        dialog.cancel()
        dialog.whenPresented { events.append("dismissed") }
        XCTAssertEqual(events, ["cancelled", "dismissed"])
    }
}

using System;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

public class Review {
    [STAThread]
    public static void Main() {
        var app = new Application();
        var status = new TextBlock { Text = "Draft" };
        var approve = new Button { Content = "Approve" };
        AutomationProperties.SetAutomationId(status, "review-status");
        AutomationProperties.SetAutomationId(approve, "approve");
        approve.Click += delegate { status.Text = "Approved"; };
        var panel = new StackPanel { Margin = new Thickness(16) };
        panel.Children.Add(status);
        panel.Children.Add(approve);
        app.Run(new Window { Title = "DevHub review", Width = 260, Height = 130, Content = panel });
    }
}
